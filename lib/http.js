// HTTP handlers shared by the Vercel functions in api/ and the Express dev
// server. They only use Node's core request/response API, so the same code
// runs in both environments.

import { isSnapshotSettling } from "./road-risk.js";

const CDN_MAX_AGE_SECONDS = 600;

/** Lets Vercel's CDN serve one response for 10 minutes, then revalidate in the background. */
export const ROAD_RISK_CACHE_CONTROL = `public, s-maxage=${CDN_MAX_AGE_SECONDS}, stale-while-revalidate=3600`;

/**
 * Cache-Control for a snapshot. The CDN decides how often the function runs,
 * and only a running function can start or retry an upstream request:
 *
 * - A provider is still loading or refreshing: `no-store`. A better snapshot
 *   follows within seconds.
 * - A provider failed and waits for its retry: cached only until the retry is
 *   due, without stale-while-revalidate, so that the next request after that
 *   reaches the function and starts the retry.
 * - Otherwise: ROAD_RISK_CACHE_CONTROL.
 */
export function roadRiskCacheControl(snapshot) {
  if (isSnapshotSettling(snapshot)) return "no-store";
  const retryTimes = Object.values(snapshot?.providers ?? {})
    .map((provider) => Date.parse(provider?.retryAt))
    .filter(Number.isFinite);
  if (retryTimes.length > 0) {
    const seconds = Math.ceil((Math.min(...retryTimes) - Date.parse(snapshot.generatedAt)) / 1000);
    if (seconds < CDN_MAX_AGE_SECONDS) return `public, s-maxage=${Math.max(1, seconds)}`;
  }
  return ROAD_RISK_CACHE_CONTROL;
}

export function sendJson(res, statusCode, body, headers = {}) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(JSON.stringify(body));
}

export function healthHandler(_req, res) {
  sendJson(res, 200, { ok: true, now: new Date().toISOString() }, { "Cache-Control": "no-store" });
}

/**
 * GET /api/road-risk for a feed from lib/road-risk.js. Upstream problems are
 * part of a normal 200 payload; a 500 means a bug in this code.
 *
 * @param {{ getSnapshot: () => Promise<object> }} feed
 * @param {{ logger?: Pick<Console, "error"> }} [options]
 */
export function createRoadRiskHandler(feed, { logger = console } = {}) {
  return async function roadRiskHandler(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(
        res,
        405,
        { error: "method-not-allowed" },
        { Allow: "GET, HEAD", "Cache-Control": "no-store" },
      );
      return;
    }
    try {
      const snapshot = await feed.getSnapshot();
      sendJson(res, 200, snapshot, { "Cache-Control": roadRiskCacheControl(snapshot) });
    } catch (error) {
      logger.error("road-risk: snapshot failed", error);
      sendJson(res, 500, { error: "internal-error" }, { "Cache-Control": "no-store" });
    }
  };
}
