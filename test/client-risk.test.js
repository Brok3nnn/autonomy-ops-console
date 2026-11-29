import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LIVE_MAX_AGE_MS,
  SIMULATION_BASELINE,
  buildRiskPanelModel,
  computeOverallRisk,
  describeProvider,
  effectiveProviderStatus,
  gaugeArcPath,
  isRiskFeedSettling,
  nextPollDelayMs,
  normalizeRoadRiskPayload,
  riskLevel,
  scoreToGaugeAngle,
  simulationInputs,
} from "../public/js/lib/risk.js";

const NOW = Date.UTC(2026, 10, 26, 9, 0, 0);
const MINUTE = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const payload = {
  generatedAt: iso(NOW),
  signals: {
    weather: { score: 40, provider: "openMeteo" },
    news: { score: null, provider: "gdelt" },
    incidents: { score: null, provider: "gdelt" },
  },
  providers: {
    openMeteo: {
      name: "Open-Meteo",
      status: "live",
      refreshing: false,
      updatedAt: iso(NOW),
      checkedAt: iso(NOW),
      retryAt: null,
      error: null,
    },
    gdelt: {
      name: "GDELT",
      status: "unavailable",
      refreshing: false,
      updatedAt: null,
      checkedAt: iso(NOW),
      retryAt: iso(NOW + 5 * 60 * 1000),
      error: "rate-limited",
    },
  },
};

/** The payload with other GDELT provider fields and, optionally, GDELT scores. */
function withGdelt(provider, scores = {}) {
  const changed = structuredClone(payload);
  Object.assign(changed.providers.gdelt, provider);
  for (const [signal, score] of Object.entries(scores)) changed.signals[signal].score = score;
  return changed;
}

/** First load on a cold server: weather is there, GDELT is still being fetched. */
const pendingPayload = withGdelt({
  status: "pending",
  refreshing: true,
  retryAt: null,
  error: null,
});

/** A last good GDELT reading from 12 minutes ago. */
const cachedPayload = withGdelt(
  { status: "cached", updatedAt: iso(NOW - 12 * MINUTE), retryAt: null, error: null },
  { news: 30, incidents: 20 },
);

describe("computeOverallRisk", () => {
  it("uses the 0.34 / 0.28 / 0.38 weights when every input is present", () => {
    assert.equal(
      computeOverallRisk({ weather: 50, news: 20, incidents: 80 }),
      Math.round(50 * 0.34 + 20 * 0.28 + 80 * 0.38),
    );
  });

  it("rescales the weights over the inputs that are available", () => {
    assert.equal(computeOverallRisk({ weather: 40, news: null, incidents: null }), 40);
    assert.equal(
      computeOverallRisk({ weather: 40, news: null, incidents: 70 }),
      Math.round((40 * 0.34 + 70 * 0.38) / (0.34 + 0.38)),
    );
  });

  it("returns null without inputs and clamps out-of-range scores", () => {
    assert.equal(
      computeOverallRisk({ weather: null, news: undefined, incidents: Number.NaN }),
      null,
    );
    assert.equal(computeOverallRisk({ weather: 250, news: 100, incidents: 100 }), 100);
  });
});

describe("risk levels and gauge", () => {
  it("bands scores at 45 and 75", () => {
    assert.equal(riskLevel(44).label, "Stable");
    assert.equal(riskLevel(45).label, "Watch closely");
    assert.equal(riskLevel(75).className, "status-hold");
  });

  it("maps 0..100 onto the upper half circle", () => {
    assert.equal(scoreToGaugeAngle(0), 180);
    assert.equal(scoreToGaugeAngle(50), 270);
    assert.equal(scoreToGaugeAngle(150), 360);
    assert.equal(
      gaugeArcPath(160, 142, 108, 180, 360),
      "M 52.00 142.00 A 108 108 0 0 1 268.00 142.00",
    );
  });
});

describe("normalizeRoadRiskPayload", () => {
  it("keeps valid scores and provider timestamps", () => {
    const normalized = normalizeRoadRiskPayload(payload);
    assert.equal(normalized.signals.weather.score, 40);
    assert.equal(normalized.providers.gdelt.retryAt, NOW + 5 * 60 * 1000);
    assert.equal(normalized.providers.openMeteo.updatedAt, NOW);
  });

  it("never shows a score from an unavailable provider or a malformed payload", () => {
    const tampered = structuredClone(payload);
    tampered.signals.news.score = 55;
    assert.equal(normalizeRoadRiskPayload(tampered).signals.news.score, null);

    const garbage = normalizeRoadRiskPayload({
      signals: { weather: { score: "high", provider: "x" } },
    });
    assert.deepEqual(garbage.signals.weather, { score: null, providerId: "x" });
    assert.equal(normalizeRoadRiskPayload(null).signals.incidents.score, null);
  });

  it("keeps the pending status and never shows a score with it", () => {
    const normalized = normalizeRoadRiskPayload(withGdelt({ status: "pending" }, { news: 55 }));
    assert.equal(normalized.providers.gdelt.status, "pending");
    assert.equal(normalized.signals.news.score, null);
    assert.equal(normalizeRoadRiskPayload(pendingPayload).providers.gdelt.refreshing, true);
    assert.equal(normalizeRoadRiskPayload(payload).providers.gdelt.refreshing, false);
    assert.equal(
      normalizeRoadRiskPayload(withGdelt({ refreshing: "yes" })).providers.gdelt.refreshing,
      false,
    );
  });
});

describe("provider status text", () => {
  const providers = normalizeRoadRiskPayload(payload).providers;

  it("treats an old 'live' reading as cached", () => {
    const old = { ...providers.openMeteo, updatedAt: NOW - LIVE_MAX_AGE_MS - 1 };
    assert.equal(effectiveProviderStatus(old, NOW), "cached");
    assert.equal(effectiveProviderStatus(providers.openMeteo, NOW), "live");
  });

  it("explains why a provider is unavailable and when it is retried", () => {
    const { status, text } = describeProvider(providers.gdelt, NOW);
    assert.equal(status, "unavailable");
    assert.match(text, /^GDELT · unavailable · rate-limited, retry \d{2}:\d{2}$/);
    assert.match(
      describeProvider({ ...providers.gdelt, error: "http-502", retryAt: null }, NOW).text,
      /HTTP 502$/,
    );
  });

  it("says that a pending provider is loading, not that it failed", () => {
    const { gdelt } = normalizeRoadRiskPayload(pendingPayload).providers;
    assert.deepEqual(describeProvider(gdelt, NOW), {
      status: "pending",
      text: "GDELT · loading (the source can take about 20 s)",
    });
    // Also while a failed first attempt is being retried.
    assert.equal(
      describeProvider({ ...gdelt, error: "timeout" }, NOW).text,
      "GDELT · loading (the source can take about 20 s)",
    );
  });

  it("shows the age of a cached value, and whether it is being refreshed", () => {
    const { gdelt } = normalizeRoadRiskPayload(cachedPayload).providers;
    assert.deepEqual(describeProvider(gdelt, NOW), {
      status: "cached",
      text: "GDELT · cached · updated 12 min ago",
    });
    assert.equal(
      describeProvider({ ...gdelt, refreshing: true }, NOW + 113 * MINUTE).text,
      "GDELT · cached · updated 2 h 5 min ago · refreshing",
    );
    assert.match(
      describeProvider({ ...gdelt, error: "rate-limited", retryAt: NOW + 5 * MINUTE }, NOW).text,
      /^GDELT · cached · updated 12 min ago · rate-limited, retry \d{2}:\d{2}$/,
    );
    const { openMeteo } = normalizeRoadRiskPayload(payload).providers;
    assert.equal(
      describeProvider(openMeteo, NOW + 45 * MINUTE).text,
      "Open-Meteo · cached · updated 45 min ago",
    );
  });
});

describe("polling", () => {
  const timing = { normalMs: 5 * MINUTE, quickMs: 20000, quickLimit: 4 };
  const pending = normalizeRoadRiskPayload(pendingPayload);
  const refreshing = normalizeRoadRiskPayload({
    ...cachedPayload,
    providers: {
      ...cachedPayload.providers,
      gdelt: { ...cachedPayload.providers.gdelt, refreshing: true },
    },
  });
  const settled = normalizeRoadRiskPayload(cachedPayload);

  it("knows when the server is still loading or refreshing a provider", () => {
    assert.equal(isRiskFeedSettling(pending), true);
    assert.equal(isRiskFeedSettling(refreshing), true);
    assert.equal(isRiskFeedSettling(settled), false);
    assert.equal(isRiskFeedSettling(normalizeRoadRiskPayload(payload)), false);
    assert.equal(isRiskFeedSettling(null), false);
  });

  it("polls again after 20 s while settling, at most four times in a row", () => {
    assert.equal(nextPollDelayMs(pending, 0, timing, NOW), 20000);
    assert.equal(nextPollDelayMs(refreshing, 3, timing, NOW), 20000);
    assert.equal(nextPollDelayMs(pending, 4, timing, NOW), 5 * MINUTE);
    assert.equal(nextPollDelayMs(settled, 0, timing, NOW), 5 * MINUTE);
    assert.equal(nextPollDelayMs(null, 0, timing, NOW), 5 * MINUTE);
  });

  it("polls again shortly after a failed provider's retry is due", () => {
    const failedUntil = (retryAt) => normalizeRoadRiskPayload(withGdelt({ retryAt: iso(retryAt) }));
    assert.equal(nextPollDelayMs(failedUntil(NOW + 60000), 0, timing, NOW), 65000);
    assert.equal(nextPollDelayMs(failedUntil(NOW + 5000), 0, timing, NOW), 20000);
    assert.equal(nextPollDelayMs(failedUntil(NOW + 30 * MINUTE), 0, timing, NOW), 5 * MINUTE);
    // The retry was due a moment ago, but the CDN still served the old response.
    assert.equal(nextPollDelayMs(failedUntil(NOW - 1000), 0, timing, NOW), 20000);
  });
});

describe("buildRiskPanelModel", () => {
  it("shows partial inputs honestly", () => {
    const model = buildRiskPanelModel(
      { payload: normalizeRoadRiskPayload(payload), error: null },
      NOW,
    );
    assert.deepEqual(
      model.entries.map((entry) => [entry.key, entry.score, entry.source.status]),
      [
        ["weather", 40, "live"],
        ["news", null, "unavailable"],
        ["incidents", null, "unavailable"],
      ],
    );
    assert.equal(model.overall.score, 40);
    assert.equal(model.overall.note, "Based on 1 of 3 inputs");
  });

  it("counts loading inputs while GDELT is pending, and all inputs once they are there", () => {
    const loading = buildRiskPanelModel(
      { payload: normalizeRoadRiskPayload(pendingPayload), error: null },
      NOW,
    );
    assert.deepEqual(
      loading.entries.map((entry) => [entry.key, entry.score, entry.source.status]),
      [
        ["weather", 40, "live"],
        ["news", null, "pending"],
        ["incidents", null, "pending"],
      ],
    );
    assert.equal(loading.overall.score, 40);
    assert.equal(loading.overall.note, "Based on 1 of 3 inputs, 2 loading");

    const complete = buildRiskPanelModel(
      { payload: normalizeRoadRiskPayload(cachedPayload), error: null },
      NOW,
    );
    assert.deepEqual(
      complete.entries.map((entry) => [entry.score, entry.source.status]),
      [
        [40, "live"],
        [30, "cached"],
        [20, "cached"],
      ],
    );
    assert.equal(complete.overall.score, Math.round(40 * 0.34 + 30 * 0.28 + 20 * 0.38));
    assert.equal(complete.overall.note, "Based on 3 of 3 inputs");
  });

  it("reports an unreachable API and the initial loading state", () => {
    const failed = buildRiskPanelModel({ payload: null, error: "unreachable" }, NOW);
    assert.equal(failed.entries[0].source.text, "Risk API unreachable");
    assert.equal(failed.overall.score, null);
    assert.equal(failed.overall.note, "No inputs available");
    const initial = buildRiskPanelModel({ payload: null, error: null }, NOW);
    assert.equal(initial.entries[0].source.status, "pending");
    assert.equal(initial.overall.note, "Waiting for first reading");
  });
});

describe("simulationInputs", () => {
  it("falls back to the neutral baseline for missing inputs", () => {
    assert.deepEqual(simulationInputs(normalizeRoadRiskPayload(payload)), {
      weather: 40,
      news: SIMULATION_BASELINE.news,
      incidents: SIMULATION_BASELINE.incidents,
    });
    assert.deepEqual(simulationInputs(null), SIMULATION_BASELINE);
  });
});
