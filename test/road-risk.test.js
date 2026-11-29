import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import {
  GDELT_URL,
  OPEN_METEO_URL,
  ProviderError,
  backoffDelayMs,
  createMemoryStore,
  createRoadRiskFeed,
  isSnapshotSettling,
  nodeHttpFetch,
  parseGdeltArticles,
  parseGdeltTimestamp,
  parseRetryAfter,
  requestText,
  scoreGdeltArticles,
  scoreWeather,
  scoreWeatherSample,
  weatherCodeRisk,
} from "../lib/road-risk.js";

const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 10, 26, 9, 0, 0);

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

const calmWeather = [{ current: { temperature_2m: 12, wind_speed_10m: 5, weather_code: 0 } }];
const gdeltBody = {
  articles: [
    { title: "Unfall auf der A1 bei Linz", seendate: "20261126T080000Z" },
    { title: "Snow storm closes Austrian pass", seendate: "20261120T080000Z" },
  ],
};

/** Fake upstream: routes by URL, counts calls, returns queued responses. */
function fakeUpstream({
  weather = () => jsonResponse(calmWeather),
  news = () => jsonResponse(gdeltBody),
} = {}) {
  const calls = { weather: 0, news: 0 };
  const fetch = async (url) => {
    if (url === OPEN_METEO_URL) {
      calls.weather += 1;
      return weather(calls.weather);
    }
    if (url === GDELT_URL) {
      calls.news += 1;
      return news(calls.news);
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return { fetch, calls };
}

function fakeClock(start = NOW) {
  let current = start;
  return { now: () => current, advance: (ms) => (current += ms) };
}

/** Stands in for waitUntil: collects the background work so a test can wait for it. */
function fakeDefer() {
  const work = [];
  return { defer: (promise) => work.push(promise), settle: () => Promise.all(work.splice(0)) };
}

/** A promise that the test settles by hand. */
function gate() {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
}

/** In-memory store that records its calls. */
function fakeStore(clock) {
  const inner = createMemoryStore({ now: clock.now });
  const calls = { get: [], set: [] };
  return {
    calls,
    get(key) {
      calls.get.push(key);
      return inner.get(key);
    },
    set(key, value, options) {
      calls.set.push({ key, value, options });
      return inner.set(key, value, options);
    },
  };
}

/** A feed with fakes for everything outside the process. */
function setup({ clock = fakeClock(), upstream = fakeUpstream(), ...config } = {}) {
  const background = fakeDefer();
  const feed = createRoadRiskFeed({
    fetch: upstream.fetch,
    now: clock.now,
    defer: background.defer,
    logger: { warn() {} },
    ...config,
  });
  /** A snapshot taken after all background work has finished. */
  const settledSnapshot = async () => {
    await feed.getSnapshot();
    await background.settle();
    return feed.getSnapshot();
  };
  return { clock, upstream, background, feed, settledSnapshot };
}

const iso = (ms) => new Date(ms).toISOString();

describe("weatherCodeRisk", () => {
  it("maps WMO weather codes to risk points", () => {
    assert.equal(weatherCodeRisk(0), 0);
    assert.equal(weatherCodeRisk(2), 5);
    assert.equal(weatherCodeRisk(45), 12);
    assert.equal(weatherCodeRisk(63), 18);
    assert.equal(weatherCodeRisk(66), 28);
    assert.equal(weatherCodeRisk(75), 32);
    assert.equal(weatherCodeRisk(95), 40);
  });

  it("treats missing codes as unknown, not as clear sky", () => {
    assert.equal(weatherCodeRisk(undefined), 8);
    assert.equal(weatherCodeRisk(null), 8);
    assert.equal(weatherCodeRisk("not-a-code"), 8);
    assert.equal(weatherCodeRisk(7), 10);
  });
});

describe("weather scoring", () => {
  it("scores calm weather at the 8-point baseline", () => {
    assert.equal(scoreWeatherSample({ temperature_2m: 12, wind_speed_10m: 5, weather_code: 0 }), 8);
  });

  it("adds wind, precipitation, temperature and code risk, capped at 100", () => {
    // wind (40-18)*2.1=46.2 -> 36, wet (1+0.9)*12=22.8, frost 10, rain code 18
    const score = scoreWeatherSample({
      wind_speed_10m: 40,
      precipitation: 1,
      rain: 1,
      temperature_2m: -3,
      weather_code: 61,
    });
    assert.equal(Math.round(score * 10) / 10, 94.8);
    assert.equal(
      scoreWeatherSample({
        wind_speed_10m: 200,
        snowfall: 50,
        temperature_2m: -20,
        weather_code: 99,
      }),
      100,
    );
  });

  it("averages all locations and accepts a single-location object", () => {
    const payload = [{ current: { weather_code: 0 } }, { current: { weather_code: 95 } }];
    assert.equal(scoreWeather(payload), Math.round((8 + 48) / 2));
    assert.equal(scoreWeather({ current: { weather_code: 0 } }), 8);
  });

  it("rejects a response without current conditions", () => {
    assert.throws(
      () => scoreWeather({ error: true }),
      (error) => error.code === "invalid-response",
    );
  });
});

describe("GDELT parsing", () => {
  it("parses seendate timestamps", () => {
    assert.equal(parseGdeltTimestamp("20261126T091500Z"), Date.UTC(2026, 10, 26, 9, 15, 0));
    assert.equal(parseGdeltTimestamp("2026-11-26"), null);
    assert.equal(parseGdeltTimestamp(undefined), null);
  });

  it("returns the article list, or an empty list for {}", () => {
    assert.equal(parseGdeltArticles(JSON.stringify(gdeltBody)).length, 2);
    assert.deepEqual(parseGdeltArticles("{}"), []);
  });

  it("recognises the plain-text rate-limit notice", () => {
    assert.throws(
      () => parseGdeltArticles("Please limit requests to one every 5 seconds."),
      (error) => error instanceof ProviderError && error.code === "rate-limited",
    );
  });

  it("rejects bodies that are not JSON objects", () => {
    assert.throws(
      () => parseGdeltArticles("<html>error</html>"),
      (error) => error.code === "invalid-response",
    );
    assert.throws(
      () => parseGdeltArticles("null"),
      (error) => error.code === "invalid-response",
    );
  });

  it("scores volume, recency and keywords", () => {
    // 2 articles, 1 within 72 h, 1 weather keyword (snow/storm), 2 incident keywords (unfall, snow/storm)
    assert.deepEqual(scoreGdeltArticles(gdeltBody.articles, NOW), {
      news: Math.round(12 + 2 * 0.9 + 1 * 1.2 + 1 * 1.5),
      incidents: Math.round(10 + 2 * 3 + 1 * 1.4),
    });
    assert.deepEqual(scoreGdeltArticles([], NOW), { news: 16, incidents: 12 });
  });
});

describe("Retry-After and backoff", () => {
  it("parses delta seconds and HTTP dates", () => {
    assert.equal(parseRetryAfter("120", NOW), 120000);
    assert.equal(parseRetryAfter(new Date(NOW + 90000).toUTCString(), NOW), 90000);
    assert.equal(parseRetryAfter("soon", NOW), null);
    assert.equal(parseRetryAfter(null, NOW), null);
    assert.equal(parseRetryAfter("999999999", NOW), 24 * 60 * MINUTE);
  });

  it("doubles the delay per failure up to the cap", () => {
    const options = { backoffBaseMs: MINUTE, backoffMaxMs: 30 * MINUTE };
    assert.deepEqual(
      [1, 2, 3, 6, 10].map((failures) => backoffDelayMs(failures, options)),
      [MINUTE, 2 * MINUTE, 4 * MINUTE, 30 * MINUTE, 30 * MINUTE],
    );
  });
});

describe("nodeHttpFetch", () => {
  let server;
  let baseUrl;
  /** Set by each test: how the local server answers. */
  let respond;

  before(async () => {
    server = http.createServer((req, res) => respond(req, res)).listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });

  it("sends the headers and returns status, response headers and body", async () => {
    let seen;
    respond = (req, res) => {
      seen = { method: req.method, url: req.url, agent: req.headers["user-agent"] };
      res.writeHead(200, { "Content-Type": "application/json", "X-Test": "yes" });
      res.write('{"articles":');
      res.end("[]}");
    };
    const response = await nodeHttpFetch(`${baseUrl}/doc?query=austria`, {
      headers: { "User-Agent": "test-agent" },
    });
    assert.deepEqual(seen, { method: "GET", url: "/doc?query=austria", agent: "test-agent" });
    assert.equal(response.ok, true);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Test"), "yes");
    assert.equal(response.headers.get("Retry-After"), null);
    assert.equal(await response.text(), '{"articles":[]}');
  });

  it("works as the transport of requestText", async () => {
    const options = { timeoutMs: 2000, nowMs: NOW };
    respond = (_req, res) => res.end("plain body");
    assert.equal(await requestText(nodeHttpFetch, baseUrl, options), "plain body");

    respond = (_req, res) => res.writeHead(429, { "Retry-After": "120" }).end("slow down");
    await assert.rejects(
      requestText(nodeHttpFetch, baseUrl, options),
      (error) => error.code === "rate-limited" && error.retryAfterMs === 120000,
    );

    respond = (_req, res) => res.writeHead(502).end();
    await assert.rejects(
      requestText(nodeHttpFetch, baseUrl, options),
      (error) => error.code === "http-502",
    );
  });

  it("is limited only by the caller's timeout, also while the body arrives", async () => {
    respond = () => {}; // accepts the request and never answers
    await assert.rejects(
      requestText(nodeHttpFetch, baseUrl, { timeoutMs: 50, nowMs: NOW }),
      (error) => error.code === "timeout",
    );

    respond = (_req, res) => res.writeHead(200).write("first half"); // and never ends
    await assert.rejects(
      requestText(nodeHttpFetch, baseUrl, { timeoutMs: 50, nowMs: NOW }),
      (error) => error.code === "timeout",
    );
  });

  it("reports a refused connection as a network error", async () => {
    const closed = http.createServer().listen(0, "127.0.0.1");
    await once(closed, "listening");
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));
    await assert.rejects(
      requestText(nodeHttpFetch, `http://127.0.0.1:${port}/`, { timeoutMs: 2000, nowMs: NOW }),
      (error) => error.code === "network-error",
    );
  });
});

describe("createRoadRiskFeed", () => {
  it("answers at once with a pending provider and serves its value later", async () => {
    const news = gate();
    const { clock, upstream, background, feed } = setup({
      upstream: fakeUpstream({ news: () => news.promise }),
    });

    const first = await feed.getSnapshot();
    assert.equal(first.generatedAt, iso(NOW));
    assert.deepEqual(first.signals.weather, { score: 8, provider: "openMeteo" });
    assert.equal(first.providers.openMeteo.status, "live");
    assert.equal(first.providers.openMeteo.refreshing, false);
    assert.deepEqual(first.providers.gdelt, {
      name: "GDELT",
      status: "pending",
      refreshing: true,
      updatedAt: null,
      checkedAt: iso(NOW),
      retryAt: null,
      error: null,
    });
    assert.deepEqual(first.signals.news, { score: null, provider: "gdelt" });
    assert.equal(isSnapshotSettling(first), true);

    clock.advance(5000);
    assert.equal((await feed.getSnapshot()).providers.gdelt.status, "pending");
    assert.equal(upstream.calls.news, 1, "the request in flight is shared, not repeated");

    clock.advance(14000);
    news.open(jsonResponse(gdeltBody));
    await background.settle();
    const later = await feed.getSnapshot();
    assert.equal(later.providers.gdelt.status, "live");
    assert.equal(later.providers.gdelt.refreshing, false);
    assert.equal(later.providers.gdelt.updatedAt, iso(NOW + 19000));
    assert.equal(typeof later.signals.news.score, "number");
    assert.equal(typeof later.signals.incidents.score, "number");
    assert.equal(isSnapshotSettling(later), false);
    assert.deepEqual(upstream.calls, { weather: 1, news: 1 });
  });

  it("serves cached values without calling upstream within the TTL", async () => {
    const { clock, upstream, settledSnapshot } = setup();
    await settledSnapshot();
    clock.advance(5 * MINUTE);
    await settledSnapshot();
    assert.deepEqual(upstream.calls, { weather: 1, news: 1 });

    clock.advance(6 * MINUTE); // weather TTL (10 min) expired, news TTL (15 min) not yet
    await settledSnapshot();
    assert.deepEqual(upstream.calls, { weather: 2, news: 1 });
  });

  it("honours 429 + Retry-After and does not call upstream while backing off", async () => {
    const warnings = [];
    const { clock, upstream, settledSnapshot } = setup({
      upstream: fakeUpstream({
        news: () =>
          jsonResponse("Please limit requests", { status: 429, headers: { "Retry-After": "600" } }),
      }),
      logger: { warn: (message) => warnings.push(message) },
    });

    const first = await settledSnapshot();
    assert.deepEqual(warnings, ["road-risk: gdelt request failed (rate-limited)"]);
    assert.equal(first.providers.gdelt.status, "unavailable");
    assert.equal(first.providers.gdelt.refreshing, false);
    assert.equal(first.providers.gdelt.error, "rate-limited");
    assert.equal(first.providers.gdelt.retryAt, iso(NOW + 10 * MINUTE));
    assert.equal(first.signals.news.score, null);
    assert.equal(first.signals.incidents.score, null);
    assert.equal(first.providers.openMeteo.status, "live");
    assert.equal(isSnapshotSettling(first), false);

    clock.advance(9 * MINUTE);
    await settledSnapshot();
    assert.equal(upstream.calls.news, 1);

    clock.advance(2 * MINUTE);
    await settledSnapshot();
    assert.equal(upstream.calls.news, 2);
  });

  it("serves the last good value with its age while a provider is rate-limited", async () => {
    const second = gate();
    const { clock, upstream, background, feed, settledSnapshot } = setup({
      upstream: fakeUpstream({
        news: (call) => (call === 1 ? jsonResponse(gdeltBody) : second.promise),
      }),
    });
    const loaded = await settledSnapshot();
    const { score } = loaded.signals.news;

    clock.advance(16 * MINUTE); // older than the news TTL: a refresh is due
    const during = await feed.getSnapshot();
    assert.equal(during.providers.gdelt.status, "cached");
    assert.equal(during.providers.gdelt.refreshing, true);
    assert.equal(during.signals.news.score, score);
    assert.equal(isSnapshotSettling(during), true);

    second.open(jsonResponse("", { status: 429, headers: { "Retry-After": "1200" } }));
    await background.settle();
    const after = await feed.getSnapshot();
    assert.deepEqual(after.providers.gdelt, {
      name: "GDELT",
      status: "cached",
      refreshing: false,
      updatedAt: iso(NOW), // the client shows this as "updated 16 min ago"
      checkedAt: iso(NOW + 16 * MINUTE),
      retryAt: iso(NOW + 36 * MINUTE), // Retry-After (20 min) outlasts the 1 min backoff
      error: "rate-limited",
    });
    assert.equal(after.signals.news.score, score);

    clock.advance(19 * MINUTE);
    const backingOff = await settledSnapshot();
    assert.equal(backingOff.providers.gdelt.status, "cached");
    assert.equal(upstream.calls.news, 2, "no request while backing off");
    clock.advance(2 * MINUTE);
    await feed.getSnapshot();
    assert.equal(upstream.calls.news, 3);
  });

  it("keeps the last good value as cached when a refresh fails", async () => {
    const { clock, feed } = setup({
      upstream: fakeUpstream({
        weather: (call) =>
          call === 1 ? jsonResponse(calmWeather) : jsonResponse({}, { status: 503 }),
      }),
    });
    await feed.getSnapshot();

    clock.advance(11 * MINUTE);
    const snapshot = await feed.getSnapshot();
    assert.equal(snapshot.providers.openMeteo.status, "cached");
    assert.equal(snapshot.providers.openMeteo.error, "http-503");
    assert.equal(snapshot.providers.openMeteo.updatedAt, iso(NOW));
    assert.equal(snapshot.signals.weather.score, 8);
    assert.equal(snapshot.providers.openMeteo.retryAt, iso(NOW + 12 * MINUTE));
  });

  it("drops a value that is older than maxStaleMs", async () => {
    const { clock, feed } = setup({
      upstream: fakeUpstream({
        weather: (call) =>
          call === 1 ? jsonResponse(calmWeather) : Promise.reject(new TypeError("fetch failed")),
      }),
      maxStaleMs: 60 * MINUTE,
    });
    await feed.getSnapshot();

    clock.advance(61 * MINUTE);
    const snapshot = await feed.getSnapshot();
    assert.equal(snapshot.providers.openMeteo.status, "unavailable");
    assert.equal(snapshot.providers.openMeteo.error, "network-error");
    assert.equal(snapshot.signals.weather.score, null);
  });

  it("shares one upstream request and one store read between concurrent snapshots", async () => {
    const clock = fakeClock();
    const store = fakeStore(clock);
    const { upstream, background, feed } = setup({ clock, store });
    await Promise.all([feed.getSnapshot(), feed.getSnapshot(), feed.getSnapshot()]);
    await background.settle();
    assert.deepEqual(upstream.calls, { weather: 1, news: 1 });
    assert.deepEqual(store.calls.get.toSorted(), [
      "road-risk:v1:gdelt",
      "road-risk:v1:gdelt:attempt",
      "road-risk:v1:openMeteo",
      "road-risk:v1:openMeteo:attempt",
    ]);
  });

  describe("timeouts", () => {
    // AbortSignal.timeout() does not keep the event loop alive; without a
    // pending timer Node 22 cancels a test before the signal fires.
    const keepAlive = (t) => {
      const timer = setTimeout(() => {}, 5000);
      t.after(() => clearTimeout(timer));
    };
    const hang = (_url, { signal }) =>
      new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );

    it("answers within the weather timeout when Open-Meteo hangs", async (t) => {
      keepAlive(t);
      const { feed } = setup({
        upstream: {
          fetch: (url, init) =>
            url === OPEN_METEO_URL ? hang(url, init) : Promise.resolve(jsonResponse(gdeltBody)),
        },
        weatherTimeoutMs: 50,
      });

      const started = performance.now();
      const snapshot = await feed.getSnapshot();
      assert.ok(performance.now() - started < 1000);
      assert.equal(snapshot.providers.openMeteo.status, "unavailable");
      assert.equal(snapshot.providers.openMeteo.error, "timeout");
    });

    it("does not wait for GDELT and gives up on it after its own timeout", async (t) => {
      keepAlive(t);
      const { background, feed } = setup({
        upstream: {
          fetch: (url, init) =>
            url === GDELT_URL ? hang(url, init) : Promise.resolve(jsonResponse(calmWeather)),
        },
        newsTimeoutMs: 80,
      });

      const started = performance.now();
      const first = await feed.getSnapshot();
      assert.ok(performance.now() - started < 60, "the snapshot must not wait for GDELT");
      assert.equal(first.providers.gdelt.status, "pending");
      assert.equal(first.providers.openMeteo.status, "live");

      await background.settle();
      const later = await feed.getSnapshot();
      assert.equal(later.providers.gdelt.status, "unavailable");
      assert.equal(later.providers.gdelt.error, "timeout");
      assert.equal(later.providers.gdelt.retryAt !== null, true);
    });
  });
});

describe("shared store", () => {
  /** Loads both providers in one feed, so that the store holds their readings from NOW. */
  async function warmStore(clock) {
    const store = fakeStore(clock);
    await setup({ clock, store }).settledSnapshot();
    return store;
  }

  it("keeps each last good reading for maxStaleMs", async () => {
    const clock = fakeClock();
    const store = await warmStore(clock);
    assert.deepEqual(
      store.calls.set.toSorted((a, b) => a.key.localeCompare(b.key)),
      [
        {
          key: "road-risk:v1:gdelt",
          value: { value: scoreGdeltArticles(gdeltBody.articles, NOW), updatedAt: NOW },
          options: { ttlSeconds: 6 * 60 * 60 },
        },
        {
          // Written before the request, so that other instances do not start their own.
          key: "road-risk:v1:gdelt:attempt",
          value: { startedAt: NOW, failures: 0, error: null, retryAt: null },
          options: { ttlSeconds: 45 },
        },
        {
          key: "road-risk:v1:openMeteo",
          value: { value: { weather: 8 }, updatedAt: NOW },
          options: { ttlSeconds: 6 * 60 * 60 },
        },
      ],
    );
  });

  it("lets a cold feed serve fresh stored readings without any upstream request", async () => {
    const clock = fakeClock();
    const store = await warmStore(clock);

    clock.advance(5 * MINUTE);
    const cold = setup({ clock, store });
    const snapshot = await cold.feed.getSnapshot();
    assert.equal(snapshot.providers.gdelt.status, "live");
    assert.equal(snapshot.providers.gdelt.updatedAt, iso(NOW));
    assert.equal(snapshot.providers.gdelt.checkedAt, null);
    assert.equal(snapshot.providers.openMeteo.status, "live");
    assert.deepEqual(snapshot.signals.weather, { score: 8, provider: "openMeteo" });
    assert.equal(isSnapshotSettling(snapshot), false);
    assert.deepEqual(cold.upstream.calls, { weather: 0, news: 0 });
  });

  it("lets a cold feed serve an old stored reading with its age while it refreshes", async () => {
    const clock = fakeClock();
    const store = await warmStore(clock);

    clock.advance(2 * 60 * MINUTE);
    const news = gate();
    const cold = setup({ clock, store, upstream: fakeUpstream({ news: () => news.promise }) });
    const first = await cold.feed.getSnapshot();
    assert.equal(first.providers.gdelt.status, "cached");
    assert.equal(first.providers.gdelt.refreshing, true);
    assert.equal(first.providers.gdelt.updatedAt, iso(NOW)); // two hours old
    assert.equal(typeof first.signals.news.score, "number");
    assert.equal(first.providers.openMeteo.status, "live", "weather is refreshed in the request");
    assert.equal(first.providers.openMeteo.updatedAt, iso(NOW + 2 * 60 * MINUTE));

    news.open(jsonResponse(gdeltBody));
    await cold.background.settle();
    const later = await cold.feed.getSnapshot();
    assert.equal(later.providers.gdelt.status, "live");
    assert.equal(later.providers.gdelt.updatedAt, iso(NOW + 2 * 60 * MINUTE));
    assert.deepEqual(cold.upstream.calls, { weather: 1, news: 1 });
    assert.equal((await store.get("road-risk:v1:gdelt")).updatedAt, NOW + 2 * 60 * MINUTE);
  });

  it("adopts a newer reading from another instance instead of calling upstream", async () => {
    const clock = fakeClock();
    const store = fakeStore(clock);
    const a = setup({ clock, store });
    const b = setup({ clock, store });
    await a.settledSnapshot();
    await b.settledSnapshot();
    assert.deepEqual(b.upstream.calls, { weather: 0, news: 0 }, "b uses a's fresh readings");

    clock.advance(16 * MINUTE);
    await a.settledSnapshot(); // a refreshes and stores the readings
    clock.advance(MINUTE);
    const adopted = await b.feed.getSnapshot();
    assert.equal(adopted.providers.gdelt.status, "live");
    assert.equal(adopted.providers.gdelt.updatedAt, iso(NOW + 16 * MINUTE));
    assert.deepEqual(b.upstream.calls, { weather: 0, news: 0 });
  });

  it("does not ask GDELT while another instance's request is in flight", async () => {
    const clock = fakeClock();
    const store = fakeStore(clock);
    const news = gate();
    const a = setup({ clock, store, upstream: fakeUpstream({ news: () => news.promise }) });
    const b = setup({ clock, store });
    await a.feed.getSnapshot();

    clock.advance(300); // a second cold instance gets a request 0.3 s later
    const waiting = await b.feed.getSnapshot();
    assert.equal(waiting.providers.gdelt.status, "pending");
    assert.equal(waiting.providers.gdelt.refreshing, true);
    assert.equal(isSnapshotSettling(waiting), true);
    assert.equal(b.upstream.calls.news, 0);

    clock.advance(18000);
    news.open(jsonResponse(gdeltBody));
    await a.background.settle();
    clock.advance(2000);
    const done = await b.feed.getSnapshot();
    assert.equal(done.providers.gdelt.status, "live");
    assert.equal(done.providers.gdelt.updatedAt, iso(NOW + 18300));
    assert.equal(b.upstream.calls.news, 0);
  });

  it("takes over when the other instance's request did not finish in time", async () => {
    const clock = fakeClock();
    const store = fakeStore(clock);
    const a = setup({ clock, store, upstream: fakeUpstream({ news: () => gate().promise }) });
    const b = setup({ clock, store });
    await a.feed.getSnapshot(); // a's request never comes back, e.g. its instance was stopped

    clock.advance(44000);
    await b.feed.getSnapshot();
    assert.equal(b.upstream.calls.news, 0, "a's request may still be running");
    clock.advance(2000);
    assert.equal((await b.settledSnapshot()).providers.gdelt.status, "live");
    assert.equal(b.upstream.calls.news, 1);
  });

  it("shares the backoff of a failed request between instances", async () => {
    const clock = fakeClock();
    const store = fakeStore(clock);
    const failing = () => fakeUpstream({ news: () => jsonResponse("", { status: 502 }) });
    const a = setup({ clock, store, upstream: failing() });
    const b = setup({ clock, store, upstream: failing() });
    await a.settledSnapshot();

    clock.advance(10000); // a new instance must not ask again 10 s after the failure
    const shared = await b.settledSnapshot();
    assert.equal(b.upstream.calls.news, 0);
    assert.deepEqual(shared.providers.gdelt, {
      name: "GDELT",
      status: "unavailable",
      refreshing: false,
      updatedAt: null,
      checkedAt: iso(NOW),
      retryAt: iso(NOW + MINUTE),
      error: "http-502",
    });

    clock.advance(MINUTE); // the retry is due; b fails as well, which doubles the delay
    const second = await b.settledSnapshot();
    assert.equal(b.upstream.calls.news, 1);
    assert.equal(second.providers.gdelt.retryAt, iso(NOW + 70000 + 2 * MINUTE));

    clock.advance(MINUTE);
    await a.settledSnapshot();
    assert.equal(a.upstream.calls.news, 1, "a waits for the backoff that b recorded");
  });

  it("ignores stored values of the wrong shape or from the future", async () => {
    for (const stored of [
      "not an object",
      { value: { news: "high", incidents: 12 }, updatedAt: NOW },
      { value: { news: 20 }, updatedAt: NOW },
      { value: { news: 20, incidents: 12 }, updatedAt: "yesterday" },
      { value: { news: 20, incidents: 12 }, updatedAt: NOW + 5 * MINUTE },
    ]) {
      const { feed } = setup({
        upstream: fakeUpstream({ news: () => gate().promise }),
        store: { get: async (key) => (key.endsWith("gdelt") ? stored : null), set: async () => {} },
      });
      const snapshot = await feed.getSnapshot();
      assert.equal(snapshot.providers.gdelt.status, "pending", JSON.stringify(stored));
      assert.equal(snapshot.signals.news.score, null);
    }
  });

  it("treats a store that fails or hangs as a miss", async () => {
    const warnings = [];
    const logger = { warn: (message) => warnings.push(message) };
    const news = gate();
    const failing = setup({
      logger,
      upstream: fakeUpstream({ news: () => news.promise }),
      store: {
        get: () => Promise.reject(new Error("store down")),
        set: () => Promise.reject(new Error("store down")),
      },
    });
    const first = await failing.feed.getSnapshot();
    assert.equal(first.providers.openMeteo.status, "live");
    assert.equal(first.providers.gdelt.status, "pending");
    news.open(jsonResponse(gdeltBody));
    await failing.background.settle();
    assert.equal((await failing.feed.getSnapshot()).providers.gdelt.status, "live");
    assert.deepEqual(warnings.toSorted(), [
      "road-risk: could not read gdelt from the store",
      "road-risk: could not read openMeteo from the store",
      "road-risk: could not save gdelt to the store", // the attempt record
      "road-risk: could not save gdelt to the store", // the reading
      "road-risk: could not save openMeteo to the store",
    ]);

    const hanging = setup({
      logger,
      storeTimeoutMs: 20,
      store: { get: () => new Promise(() => {}), set: () => new Promise(() => {}) },
    });
    const started = performance.now();
    const snapshot = await hanging.feed.getSnapshot();
    assert.ok(performance.now() - started < 1000);
    assert.equal(snapshot.providers.openMeteo.status, "live");
    await hanging.background.settle();
  });
});

describe("createMemoryStore", () => {
  it("returns copies and drops entries after their TTL", async () => {
    const clock = fakeClock();
    const store = createMemoryStore({ now: clock.now });
    const value = { value: { weather: 8 }, updatedAt: NOW };
    await store.set("key", value, { ttlSeconds: 60 });
    value.updatedAt = 0;
    assert.deepEqual(await store.get("key"), { value: { weather: 8 }, updatedAt: NOW });
    assert.equal(await store.get("other"), null);

    clock.advance(61 * 1000);
    assert.equal(await store.get("key"), null);
  });
});
