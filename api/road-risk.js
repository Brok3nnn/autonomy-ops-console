// Vercel function: GET /api/road-risk. The feed lives in lib/road-risk.js.
// This file adds the two things only the platform can provide:
//
//   waitUntil      keeps the function running after the response is sent, so
//                  the background request to GDELT (about 20 s) can finish
//   Runtime Cache  keeps each provider's last good reading where the next
//                  function instance finds it after a cold start
//
// Outside Vercel both degrade gracefully: waitUntil does nothing and
// getCache() falls back to memory.

import { getCache, waitUntil } from "@vercel/functions";
import { createRoadRiskHandler } from "../lib/http.js";
import { createRoadRiskFeed } from "../lib/road-risk.js";

// On the Hobby plan the Runtime Cache is shared by all projects of an
// account, hence the namespace.
const cache = getCache({ namespace: "autonomy-ops-console" });

/** @type {import("../lib/road-risk.js").ReadingStore} */
const store = {
  get: (key) => cache.get(key),
  set: (key, value, { ttlSeconds }) => cache.set(key, value, { ttl: ttlSeconds }),
};

export default createRoadRiskHandler(createRoadRiskFeed({ store, defer: waitUntil }));
