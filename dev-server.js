// Local server: serves public/ and mounts the handlers from lib/http.js that
// Vercel deploys through api/. The road-risk feed gets an in-memory store in
// place of the Vercel Runtime Cache; a long-lived process needs no waitUntil.
// Not used in production on Vercel.

import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createRoadRiskHandler, healthHandler } from "./lib/http.js";
import { createMemoryStore, createRoadRiskFeed } from "./lib/road-risk.js";

const PUBLIC_DIR = fileURLToPath(new URL("./public/", import.meta.url));

function localRoadRiskHandler() {
  return createRoadRiskHandler(createRoadRiskFeed({ store: createMemoryStore() }));
}

/** @param {{ health?: Function, roadRisk?: Function }} [handlers] injectable for tests */
export function createApp({ health = healthHandler, roadRisk = localRoadRiskHandler() } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.all("/api/health", health);
  app.all("/api/road-risk", roadRisk);
  app.use(express.static(PUBLIC_DIR));
  return app;
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  const port = Number(process.env.PORT) || 3000;
  const server = createApp().listen(port, () => {
    console.log(`Autonomy Ops console running on http://localhost:${port}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
