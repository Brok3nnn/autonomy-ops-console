// Road-risk feed shared by the Vercel function (api/road-risk.js) and the
// Express dev server. It turns two public sources into 0-100 scores:
//
//   weather    Open-Meteo current conditions in six Austrian cities
//   news       GDELT article list for Austrian road and traffic news
//   incidents  the same GDELT articles, counted for incident keywords
//
// A snapshot never waits for a slow source. Open-Meteo answers quickly and is
// awaited, bounded by its timeout. GDELT needs about 20 s or more, so it is
// refreshed in the background: a snapshot reports the freshest value it has (memory, else
// the shared store) or the provider as "pending". Each provider has its own
// refresh interval, backs off after failures (honouring 429 and Retry-After)
// and keeps its last good value for up to six hours.

import http from "node:http";
import https from "node:https";

/** Cities sampled for weather, as [name, latitude, longitude]. */
export const WEATHER_LOCATIONS = [
  ["Vienna", 48.2082, 16.3738],
  ["Graz", 47.0707, 15.4395],
  ["Salzburg", 47.8095, 13.055],
  ["Innsbruck", 47.2692, 11.4041],
  ["Klagenfurt", 46.6247, 14.3053],
  ["Linz", 48.3069, 14.2858],
];

export const OPEN_METEO_URL =
  "https://api.open-meteo.com/v1/forecast" +
  `?latitude=${WEATHER_LOCATIONS.map(([, lat]) => lat).join(",")}` +
  `&longitude=${WEATHER_LOCATIONS.map(([, , lng]) => lng).join(",")}` +
  "&current=temperature_2m,precipitation,rain,snowfall,wind_speed_10m,weather_code";

export const GDELT_QUERY = "austria (traffic OR road OR accident OR closure OR weather)";
export const GDELT_URL =
  "https://api.gdeltproject.org/api/v2/doc/doc" +
  `?query=${encodeURIComponent(GDELT_QUERY)}&mode=ArtList&maxrecords=50&format=json`;

const USER_AGENT = "autonomy-ops-console/1.1 (+https://github.com/Brok3nnn/autonomy-ops-console)";

export const DEFAULT_OPTIONS = {
  /** Open-Meteo is awaited by the request, so this bounds the response time. */
  weatherTimeoutMs: 2500,
  /**
   * GDELT is refreshed in the background, never awaited. Measured on
   * 2026-11-29: 10-16 s for the TLS handshake alone, 18-28 s in total.
   */
  newsTimeoutMs: 45 * 1000,
  /** A value younger than its provider's TTL is served without a request. */
  weatherTtlMs: 10 * 60 * 1000,
  newsTtlMs: 15 * 60 * 1000,
  /** After this, a last good value is dropped. Entries in the shared store live as long. */
  maxStaleMs: 6 * 60 * 60 * 1000,
  /** Backoff after consecutive failures: base * 2^(failures - 1), capped. */
  backoffBaseMs: 60 * 1000,
  backoffMaxMs: 30 * 60 * 1000,
  /** A store read or write that takes longer counts as failed. */
  storeTimeoutMs: 500,
};

/** Longest Retry-After we honour, so a bogus header cannot disable a provider for days. */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const toNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A failed upstream call. `code` is part of the API response. */
export class ProviderError extends Error {
  /**
   * @param {"timeout" | "network-error" | "rate-limited" | "invalid-response" | `http-${number}`} code
   * @param {{ retryAfterMs?: number | null, cause?: unknown }} [details]
   */
  constructor(code, { retryAfterMs = null, cause } = {}) {
    super(code, { cause });
    this.name = "ProviderError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

// ---------------------------------------------------------------------------
// Scoring (pure)
// ---------------------------------------------------------------------------

/**
 * Risk points for a WMO weather code as used by Open-Meteo.
 * Unknown or missing codes count as mildly risky.
 */
export function weatherCodeRisk(code) {
  if (code === null || code === undefined || code === "") return 8;
  const value = Number(code);
  if (Number.isNaN(value)) return 8;
  if (value === 0) return 0; // clear sky
  if ([1, 2].includes(value)) return 5; // mainly clear, partly cloudy
  if ([3, 45, 48].includes(value)) return 12; // overcast, fog
  if ([51, 53, 55, 61, 63, 65, 80, 81, 82].includes(value)) return 18; // drizzle, rain, showers
  if ([56, 57, 66, 67].includes(value)) return 28; // freezing drizzle and rain
  if ([71, 73, 75, 77, 85, 86].includes(value)) return 32; // snow
  if ([95, 96, 99].includes(value)) return 40; // thunderstorm
  return 10;
}

/** 0-100 risk for one location's `current` block. */
export function scoreWeatherSample(current = {}) {
  const wind = toNumber(current.wind_speed_10m); // km/h
  const precipitation = toNumber(current.precipitation); // mm
  const rain = toNumber(current.rain); // mm
  const snowfall = toNumber(current.snowfall); // cm
  const temperature = toNumber(current.temperature_2m); // °C

  const windRisk = clamp((wind - 18) * 2.1, 0, 36);
  const wetRisk = clamp((precipitation + rain * 0.9 + snowfall * 1.3) * 12, 0, 36);
  let temperatureRisk = 0;
  if (temperature <= -7) temperatureRisk = 18;
  else if (temperature <= -1) temperatureRisk = 10;
  else if (temperature >= 35) temperatureRisk = 16;
  else if (temperature >= 30) temperatureRisk = 10;

  return clamp(
    8 + windRisk + wetRisk + temperatureRisk + weatherCodeRisk(current.weather_code),
    0,
    100,
  );
}

/**
 * Average risk over all locations in an Open-Meteo response (an array for
 * several locations, an object for one).
 */
export function scoreWeather(payload) {
  const samples = (Array.isArray(payload) ? payload : [payload]).filter(
    (sample) => sample?.current,
  );
  if (samples.length === 0) throw new ProviderError("invalid-response");
  const total = samples.reduce((sum, sample) => sum + scoreWeatherSample(sample.current), 0);
  return Math.round(total / samples.length);
}

/** GDELT "seendate" (e.g. 20261126T091500Z) to epoch ms, or null. */
export function parseGdeltTimestamp(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(value ?? ""));
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/**
 * Articles from a GDELT DOC API response body. GDELT sometimes answers a
 * rate limit with HTTP 200 and a plain-text notice, and an empty result with
 * `{}`, so the body is checked before parsing.
 */
export function parseGdeltArticles(text) {
  if (/please limit requests/i.test(text)) throw new ProviderError("rate-limited");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new ProviderError("invalid-response", { cause: error });
  }
  if (payload === null || typeof payload !== "object") throw new ProviderError("invalid-response");
  return Array.isArray(payload.articles) ? payload.articles : [];
}

// German terms are deliberate: many Austrian outlets publish in German.
const INCIDENT_KEYWORDS = [
  "accident",
  "crash",
  "collision",
  "closure",
  "blocked",
  "flood",
  "snow",
  "storm",
  "fire",
  "jam",
  "unfall",
  "sperre",
];
const WEATHER_KEYWORDS = ["weather", "rain", "snow", "storm", "wind", "fog", "ice", "wetter"];
const RECENT_WINDOW_MS = 72 * 60 * 60 * 1000;

/**
 * News and incident scores from GDELT article titles: article volume,
 * articles seen in the last 72 hours, and weather / incident keywords.
 */
export function scoreGdeltArticles(articles, nowMs) {
  if (articles.length === 0) return { news: 16, incidents: 12 };

  let incidentMentions = 0;
  let weatherMentions = 0;
  let recentMentions = 0;
  for (const article of articles) {
    const title = String(article?.title ?? "").toLowerCase();
    if (INCIDENT_KEYWORDS.some((keyword) => title.includes(keyword))) incidentMentions += 1;
    if (WEATHER_KEYWORDS.some((keyword) => title.includes(keyword))) weatherMentions += 1;
    const seenAt = parseGdeltTimestamp(article?.seendate);
    if (seenAt !== null && seenAt >= nowMs - RECENT_WINDOW_MS) recentMentions += 1;
  }

  return {
    news: Math.round(
      clamp(12 + articles.length * 0.9 + recentMentions * 1.2 + weatherMentions * 1.5, 8, 95),
    ),
    incidents: Math.round(clamp(10 + incidentMentions * 3 + recentMentions * 1.4, 8, 98)),
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** Retry-After as milliseconds: delta-seconds or an HTTP date. Null if absent or invalid. */
export function parseRetryAfter(value, nowMs) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const text = String(value).trim();
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - nowMs;
  if (!Number.isFinite(ms)) return null;
  return clamp(ms, 0, MAX_RETRY_AFTER_MS);
}

/**
 * A minimal `fetch` for GET requests, built on node:http and node:https.
 *
 * Node's own fetch gives up when connecting (TCP and TLS handshake) takes
 * longer than 10 s, and that limit cannot be changed without the undici
 * package. GDELT's TLS handshake alone often takes longer, so this function
 * has no timeout of its own: the caller's `signal` is the only limit.
 *
 * It supports what requestText() uses: `headers` and `signal` going in, and
 * `ok`, `status`, `headers.get()` and `text()` coming out. It does not follow
 * redirects and does not ask for compression.
 */
export function nodeHttpFetch(url, { headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === "http:" ? http : https;
    const request = transport.get(target, { headers, signal }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const status = response.statusCode;
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: (name) => response.headers[name.toLowerCase()] ?? null },
          text: async () => body,
        });
      });
    });
    request.on("error", reject);
  });
}

/**
 * GET a URL and read the body as text within one timeout. Maps every failure
 * to a ProviderError; 429 and 503 carry their Retry-After.
 */
export async function requestText(fetchImpl, url, { timeoutMs, nowMs }) {
  let response;
  let text;
  try {
    response = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    const isTimeout = error?.name === "TimeoutError" || error?.name === "AbortError";
    throw new ProviderError(isTimeout ? "timeout" : "network-error", { cause: error });
  }

  if (response.ok) return text;
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), nowMs);
  if (response.status === 429) throw new ProviderError("rate-limited", { retryAfterMs });
  throw new ProviderError(`http-${response.status}`, {
    retryAfterMs: response.status === 503 ? retryAfterMs : null,
  });
}

// ---------------------------------------------------------------------------
// Providers, cache and shared store
// ---------------------------------------------------------------------------

/** Delay before the next attempt after `failures` consecutive failures. */
export function backoffDelayMs(failures, { backoffBaseMs, backoffMaxMs }) {
  return Math.min(backoffBaseMs * 2 ** Math.max(0, failures - 1), backoffMaxMs);
}

/**
 * `background: false` providers are awaited by a snapshot, bounded by their
 * timeout. `background: true` providers are too slow for that: a snapshot
 * starts their refresh and answers without waiting for it.
 */
const PROVIDERS = {
  openMeteo: {
    name: "Open-Meteo",
    ttlOption: "weatherTtlMs",
    timeoutOption: "weatherTimeoutMs",
    background: false,
    async load(context) {
      const text = await requestText(context.fetch, OPEN_METEO_URL, context);
      let payload;
      try {
        payload = JSON.parse(text);
      } catch (error) {
        throw new ProviderError("invalid-response", { cause: error });
      }
      return { weather: scoreWeather(payload) };
    },
  },
  gdelt: {
    name: "GDELT",
    ttlOption: "newsTtlMs",
    timeoutOption: "newsTimeoutMs",
    background: true,
    async load(context) {
      const text = await requestText(context.fetch, GDELT_URL, context);
      return scoreGdeltArticles(parseGdeltArticles(text), context.nowMs);
    },
  },
};

/** Which provider and which field of its value each signal comes from. */
const SIGNALS = {
  weather: "openMeteo",
  news: "gdelt",
  incidents: "gdelt",
};

/** The fields of each provider's value, e.g. gdelt -> ["news", "incidents"]. */
const PROVIDER_FIELDS = Object.fromEntries(
  Object.keys(PROVIDERS).map((id) => [
    id,
    Object.keys(SIGNALS).filter((signal) => SIGNALS[signal] === id),
  ]),
);

/**
 * Where last good readings are kept so that another instance can use them:
 * the Vercel Runtime Cache in production (see api/road-risk.js), a Map in the
 * dev server and the tests. `get` resolves to the stored value or null.
 *
 * @typedef {object} ReadingStore
 * @property {(key: string) => Promise<unknown>} get
 * @property {(key: string, value: unknown, options: { ttlSeconds: number }) => Promise<void>} set
 */

/** Store keys carry a version, so a changed value format never meets old entries. */
const storeKey = (id) => `road-risk:v1:${id}`;

/**
 * Key of a provider's attempt record `{ startedAt, failures, error, retryAt }`.
 * Function instances do not share memory, so without it two cold instances
 * would ask GDELT at the same moment, and a new instance would ask again
 * right after another one was rate-limited.
 */
const attemptKey = (id) => `${storeKey(id)}:attempt`;

/** Instances write their own clock into the store; tolerate this much disagreement. */
const MAX_CLOCK_SKEW_MS = 60 * 1000;

/** In-process {@link ReadingStore}. Entries expire after their TTL. */
export function createMemoryStore({ now = Date.now } = {}) {
  const items = new Map();
  return {
    async get(key) {
      const item = items.get(key);
      if (!item) return null;
      if (now() >= item.expiresAt) {
        items.delete(key);
        return null;
      }
      return structuredClone(item.value);
    },
    async set(key, value, { ttlSeconds }) {
      items.set(key, { value: structuredClone(value), expiresAt: now() + ttlSeconds * 1000 });
    },
  };
}

/** Rejects when `promise` has not settled after `ms`. */
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function toIso(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Creates an independent feed with its own cache.
 *
 * @param {object} [config] any of DEFAULT_OPTIONS, plus:
 * @param {typeof nodeHttpFetch} [config.fetch] tests pass a fake; `Response` objects fit
 * @param {() => number} [config.now]
 * @param {ReadingStore | null} [config.store] shares last good readings between instances
 * @param {(work: Promise<unknown>) => void} [config.defer] receives every refresh, including
 *   its store write. A host that stops when the response is sent passes a function that keeps
 *   it running until the promise settles (`waitUntil` on Vercel). The promise never rejects.
 * @param {Pick<Console, "warn">} [config.logger]
 */
export function createRoadRiskFeed({
  fetch: fetchImpl = nodeHttpFetch,
  now = Date.now,
  store = null,
  defer = () => {},
  logger = console,
  ...overrides
} = {}) {
  const options = { ...DEFAULT_OPTIONS, ...overrides };
  const entries = Object.fromEntries(
    Object.keys(PROVIDERS).map((id) => [
      id,
      {
        value: null,
        updatedAt: null,
        checkedAt: null,
        error: null,
        failures: 0,
        retryAt: null,
        inFlight: null,
        storeRead: null,
        /** Until when another instance's request, seen in the store, may still be running. */
        remoteUntil: null,
      },
    ]),
  );

  function hasUsableValue(entry, nowMs) {
    return entry.value !== null && nowMs - entry.updatedAt <= options.maxStaleMs;
  }

  function isFresh(id, nowMs) {
    const entry = entries[id];
    return entry.value !== null && nowMs - entry.updatedAt < options[PROVIDERS[id].ttlOption];
  }

  /** A stored reading of the right shape that is not from the future. */
  function isStoredReading(id, stored, nowMs) {
    return (
      stored !== null &&
      typeof stored === "object" &&
      Number.isFinite(stored.updatedAt) &&
      stored.updatedAt <= nowMs + MAX_CLOCK_SKEW_MS &&
      stored.value !== null &&
      typeof stored.value === "object" &&
      PROVIDER_FIELDS[id].every((field) => Number.isFinite(stored.value[field]))
    );
  }

  /** Adopts a stored reading if it is newer than the one in memory. */
  function adoptReading(id, stored) {
    const entry = entries[id];
    if (!isStoredReading(id, stored, now())) return;
    if (entry.updatedAt !== null && stored.updatedAt <= entry.updatedAt) return;
    entry.value = Object.fromEntries(
      PROVIDER_FIELDS[id].map((field) => [field, stored.value[field]]),
    );
    entry.updatedAt = stored.updatedAt;
    if (entry.checkedAt === null || stored.updatedAt >= entry.checkedAt) {
      // Another instance succeeded after our last attempt: the provider works again.
      entry.error = null;
      entry.failures = 0;
      entry.retryAt = null;
    }
  }

  /**
   * Takes over what another instance recorded about its last request: its
   * backoff after a failure, or the fact that its request is still running.
   */
  function adoptAttempt(id, record) {
    const entry = entries[id];
    const nowMs = now();
    entry.remoteUntil = null;
    const isRecord =
      record !== null &&
      typeof record === "object" &&
      Number.isFinite(record.startedAt) &&
      Number.isInteger(record.failures) &&
      (record.retryAt === null || Number.isFinite(record.retryAt));
    if (!isRecord || isFresh(id, nowMs)) return;

    entry.failures = Math.max(entry.failures, record.failures);
    if (record.retryAt === null) {
      const runsUntil = record.startedAt + options[PROVIDERS[id].timeoutOption];
      if (PROVIDERS[id].background && nowMs < runsUntil) entry.remoteUntil = runsUntil;
    } else if (record.retryAt > nowMs && record.retryAt > (entry.retryAt ?? 0)) {
      entry.checkedAt = record.startedAt;
      entry.error = typeof record.error === "string" ? record.error : "invalid-response";
      entry.retryAt = record.retryAt;
    }
  }

  /** Reads both store records of a provider. A store that fails or is slow counts as a miss. */
  async function readStore(id) {
    try {
      const [reading, record] = await withTimeout(
        Promise.all([store.get(storeKey(id)), store.get(attemptKey(id))]),
        options.storeTimeoutMs,
      );
      adoptReading(id, reading);
      adoptAttempt(id, record);
    } catch (error) {
      logger.warn(`road-risk: could not read ${id} from the store`, error);
    }
  }

  /** Writes to the store. Never rejects: a failed write only costs the sharing. */
  async function writeStore(id, key, value, ttlMs) {
    try {
      await withTimeout(
        store.set(key, value, { ttlSeconds: Math.ceil(ttlMs / 1000) }),
        options.storeTimeoutMs,
      );
    } catch (error) {
      logger.warn(`road-risk: could not save ${id} to the store`, error);
    }
  }

  /** After a request: the reading on success, the backoff on failure. */
  function writeOutcome(id, succeeded) {
    const entry = entries[id];
    if (succeeded) {
      const reading = { value: entry.value, updatedAt: entry.updatedAt };
      return writeStore(id, storeKey(id), reading, options.maxStaleMs);
    }
    const record = {
      startedAt: entry.checkedAt,
      failures: entry.failures,
      error: entry.error,
      retryAt: entry.retryAt,
    };
    // Kept beyond the retry time, so that the next failure anywhere doubles the delay.
    const ttlMs = Math.max(options.backoffMaxMs, entry.retryAt - now());
    return writeStore(id, attemptKey(id), record, ttlMs);
  }

  function isRefreshedElsewhere(entry, nowMs) {
    return entry.remoteUntil !== null && nowMs < entry.remoteUntil;
  }

  /** One upstream request. Resolves to whether it produced a value; never rejects. */
  async function attempt(id) {
    const provider = PROVIDERS[id];
    const entry = entries[id];
    entry.checkedAt = now();
    try {
      entry.value = await provider.load({
        fetch: fetchImpl,
        timeoutMs: options[provider.timeoutOption],
        nowMs: now(),
      });
      entry.updatedAt = now();
      entry.error = null;
      entry.failures = 0;
      entry.retryAt = null;
      return true;
    } catch (error) {
      const failure =
        error instanceof ProviderError
          ? error
          : new ProviderError("invalid-response", { cause: error });
      entry.error = failure.code;
      entry.failures += 1;
      entry.retryAt =
        now() + Math.max(backoffDelayMs(entry.failures, options), failure.retryAfterMs ?? 0);
      logger.warn(`road-risk: ${id} request failed (${failure.code})`);
      return false;
    } finally {
      entry.inFlight = null;
    }
  }

  /** Starts an upstream request, or returns the one in flight: concurrent snapshots share it. */
  function startRefresh(id) {
    const entry = entries[id];
    if (entry.inFlight === null) {
      // Tell other instances first that this slow request is running.
      const timeoutMs = options[PROVIDERS[id].timeoutOption];
      const marker = { startedAt: now(), failures: entry.failures, error: null, retryAt: null };
      const announced =
        store && PROVIDERS[id].background
          ? writeStore(id, attemptKey(id), marker, timeoutMs)
          : Promise.resolve();
      entry.inFlight = attempt(id);
      defer(
        entry.inFlight.then(async (succeeded) => {
          await announced;
          if (store) await writeOutcome(id, succeeded);
        }),
      );
    }
    return entry.inFlight;
  }

  /**
   * Makes sure a provider has its freshest value or that a refresh is on its
   * way. Returns as soon as nothing is left to wait for.
   */
  async function prepare(id) {
    const entry = entries[id];
    if (isFresh(id, now())) return;

    if (entry.inFlight === null) {
      if (store) {
        // Another instance may have refreshed the value; that saves an upstream request.
        entry.storeRead ??= readStore(id).finally(() => {
          entry.storeRead = null;
        });
        await entry.storeRead;
      }
      const nowMs = now();
      const isBackingOff = entry.retryAt !== null && nowMs < entry.retryAt;
      if (isFresh(id, nowMs) || isBackingOff || isRefreshedElsewhere(entry, nowMs)) return;
    }

    const refresh = startRefresh(id);
    if (!PROVIDERS[id].background) await refresh;
  }

  function describe(id, nowMs) {
    const provider = PROVIDERS[id];
    const entry = entries[id];
    const usable = hasUsableValue(entry, nowMs);
    const refreshing = entry.inFlight !== null || isRefreshedElsewhere(entry, nowMs);
    let status;
    if (isFresh(id, nowMs)) status = "live";
    else if (usable) status = "cached";
    else status = refreshing ? "pending" : "unavailable";
    return {
      name: provider.name,
      status,
      refreshing,
      updatedAt: usable ? toIso(entry.updatedAt) : null,
      checkedAt: toIso(entry.checkedAt),
      retryAt: entry.retryAt !== null && entry.retryAt > nowMs ? toIso(entry.retryAt) : null,
      error: entry.error,
    };
  }

  /**
   * Returns the API payload. Waits for Open-Meteo at most `weatherTimeoutMs`
   * (plus one store read on a cold start) and never for GDELT.
   *
   * Provider status: `live` (value within its refresh interval), `cached`
   * (older last good value), `pending` (no value yet, first request in
   * flight) or `unavailable` (no value, last request failed). `refreshing`
   * tells that a request is in flight, here or in another instance, so a
   * newer value will follow.
   */
  async function getSnapshot() {
    await Promise.all(Object.keys(PROVIDERS).map((id) => prepare(id)));
    const nowMs = now();

    const providers = Object.fromEntries(
      Object.keys(PROVIDERS).map((id) => [id, describe(id, nowMs)]),
    );
    const signals = Object.fromEntries(
      Object.entries(SIGNALS).map(([signal, id]) => {
        const entry = entries[id];
        const score = hasUsableValue(entry, nowMs) ? entry.value[signal] : null;
        return [signal, { score, provider: id }];
      }),
    );
    return { generatedAt: toIso(nowMs), signals, providers };
  }

  return { getSnapshot };
}

/**
 * True while a provider of a snapshot is loading its first value or
 * refreshing an old one, i.e. while a better snapshot is seconds away.
 */
export function isSnapshotSettling(snapshot) {
  return Object.values(snapshot?.providers ?? {}).some(
    (provider) => provider?.status === "pending" || provider?.refreshing === true,
  );
}
