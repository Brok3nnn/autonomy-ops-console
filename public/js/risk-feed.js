// Polls /api/road-risk. The endpoint is CDN-cached and never forced to
// refresh from here; a failed poll keeps the last payload on screen.

import { ROAD_RISK_URL, TIMING } from "./config.js";
import { nextPollDelayMs, normalizeRoadRiskPayload } from "./lib/risk.js";
import { state } from "./state.js";

function describeRequestError(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timed out";
  if (error?.status) return `HTTP ${error.status}`;
  return "unreachable";
}

export async function refreshRoadRisk() {
  if (state.risk.inFlight) return;
  state.risk.inFlight = true;
  try {
    const response = await fetch(ROAD_RISK_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(TIMING.roadRiskRequestTimeoutMs),
    });
    if (!response.ok)
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    state.risk.payload = normalizeRoadRiskPayload(await response.json());
    state.risk.error = null;
  } catch (error) {
    state.risk.error = describeRequestError(error);
    console.warn("Road risk request failed:", error);
  } finally {
    state.risk.inFlight = false;
  }
}

/**
 * Fetches now and then every TIMING.roadRiskPollMs; calls `onUpdate` after
 * each attempt. While a provider is still loading on the server (GDELT takes
 * about 20 s), the next polls follow after TIMING.roadRiskQuickPollMs, so the
 * reading appears without a reload. After a failed upstream request the next
 * poll follows when the server's retry is due.
 */
export function startRoadRiskPolling(onUpdate) {
  const timing = {
    normalMs: TIMING.roadRiskPollMs,
    quickMs: TIMING.roadRiskQuickPollMs,
    quickLimit: TIMING.roadRiskQuickPollLimit,
  };
  let quickPollsDone = 0;
  const poll = async () => {
    await refreshRoadRisk();
    onUpdate();
    const delay = nextPollDelayMs(state.risk.payload, quickPollsDone, timing, Date.now());
    quickPollsDone = delay === timing.quickMs ? quickPollsDone + 1 : 0;
    setTimeout(poll, delay);
  };
  poll();
}
