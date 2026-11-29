import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { createApp } from "../dev-server.js";
import {
  ROAD_RISK_CACHE_CONTROL,
  createRoadRiskHandler,
  roadRiskCacheControl,
} from "../lib/http.js";
import { GDELT_URL, OPEN_METEO_URL } from "../lib/road-risk.js";

/** Minimal stand-in for Node's ServerResponse. */
function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body) {
      this.body = body;
    },
  };
}

const snapshot = {
  generatedAt: "2026-11-26T09:00:00.000Z",
  signals: {},
  providers: {
    openMeteo: { status: "live", refreshing: false },
    gdelt: { status: "unavailable", refreshing: false },
  },
};

/**
 * Stands in for https.get in tests that run a real feed, so that they stay
 * off the network: calm weather from Open-Meteo, one article from GDELT.
 */
function fakeHttpsGet(url, _options, onResponse) {
  const bodies = {
    [OPEN_METEO_URL]: [{ current: { temperature_2m: 12, weather_code: 0 } }],
    [GDELT_URL]: { articles: [{ title: "Unfall auf der A1", seendate: "20261126T080000Z" }] },
  };
  const request = new EventEmitter();
  queueMicrotask(() => {
    const body = bodies[String(url)];
    if (!body) return request.emit("error", new Error(`unexpected URL ${url}`));
    const response = Readable.from([Buffer.from(JSON.stringify(body))]);
    onResponse(Object.assign(response, { statusCode: 200, headers: {} }));
  });
  return request;
}

/** Lets promise chains that are already resolvable run to their end. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("road-risk handler", () => {
  it("returns a complete snapshot with CDN cache headers", async () => {
    const res = fakeResponse();
    await createRoadRiskHandler({ getSnapshot: async () => snapshot })({ method: "GET" }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], ROAD_RISK_CACHE_CONTROL);
    assert.match(res.headers["content-type"], /application\/json/);
    assert.deepEqual(JSON.parse(res.body), snapshot);
  });

  it("does not let the CDN keep a snapshot that is still loading or refreshing", async () => {
    for (const gdelt of [
      { status: "pending", refreshing: true },
      { status: "cached", refreshing: true },
    ]) {
      const res = fakeResponse();
      const incomplete = { ...snapshot, providers: { ...snapshot.providers, gdelt } };
      await createRoadRiskHandler({ getSnapshot: async () => incomplete })({ method: "GET" }, res);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["cache-control"], "no-store", gdelt.status);
      assert.deepEqual(JSON.parse(res.body), incomplete);
    }
  });

  it("caches a snapshot with a failed provider only until its retry is due", async () => {
    const failed = (retryAt) => ({
      ...snapshot,
      providers: {
        ...snapshot.providers,
        gdelt: { status: "unavailable", refreshing: false, retryAt },
      },
    });
    const res = fakeResponse();
    const handler = createRoadRiskHandler({
      getSnapshot: async () => failed("2026-11-26T09:00:58.500Z"),
    });
    await handler({ method: "GET" }, res);
    assert.equal(res.headers["cache-control"], "public, s-maxage=59");

    // Two failed providers: the earlier retry counts. A retry in the past still gets a second.
    const both = failed("2026-11-26T09:04:00.000Z");
    both.providers.openMeteo = { status: "cached", retryAt: "2026-11-26T09:02:00.000Z" };
    assert.equal(roadRiskCacheControl(both), "public, s-maxage=120");
    assert.equal(roadRiskCacheControl(failed("2026-11-26T08:59:00.000Z")), "public, s-maxage=1");

    // A retry later than the normal lifetime, no retry, or a malformed one: the normal header.
    for (const retryAt of ["2026-11-26T09:30:00.000Z", null, "soon"]) {
      assert.equal(roadRiskCacheControl(failed(retryAt)), ROAD_RISK_CACHE_CONTROL);
    }
  });

  it("rejects other methods with 405", async () => {
    const res = fakeResponse();
    await createRoadRiskHandler({ getSnapshot: async () => snapshot })({ method: "POST" }, res);
    assert.equal(res.statusCode, 405);
    assert.equal(res.headers.allow, "GET, HEAD");
  });

  it("answers 500 without caching when the feed throws", async () => {
    const res = fakeResponse();
    const logger = { error: () => {} };
    const handler = createRoadRiskHandler(
      { getSnapshot: async () => Promise.reject(new Error("bug")) },
      { logger },
    );
    await handler({ method: "GET" }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.headers["cache-control"], "no-store");
  });
});

describe("platform wiring", () => {
  it("runs the Vercel function outside Vercel, with memory in place of the Runtime Cache", async (t) => {
    t.mock.method(https, "get", fakeHttpsGet);
    const warn = t.mock.method(console, "warn", () => {});
    const { default: handler } = await import("../api/road-risk.js");

    const first = fakeResponse();
    await handler({ method: "GET" }, first);
    assert.equal(first.statusCode, 200);
    assert.equal(JSON.parse(first.body).providers.openMeteo.status, "live");

    await flush(); // the GDELT request and the store write finish in the background
    const second = fakeResponse();
    await handler({ method: "GET" }, second);
    const body = JSON.parse(second.body);
    assert.equal(body.providers.gdelt.status, "live");
    assert.equal(typeof body.signals.news.score, "number");
    assert.equal(second.headers["cache-control"], ROAD_RISK_CACHE_CONTROL);
    const ownWarnings = warn.mock.calls.filter(({ arguments: [message] }) =>
      String(message).startsWith("road-risk:"),
    );
    assert.deepEqual(ownWarnings, [], "store reads and writes must work");
  });

  it("gives the dev server its own feed", async (t) => {
    t.mock.method(https, "get", fakeHttpsGet);
    const server = createApp().listen(0);
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/road-risk`;

    const first = await (await fetch(url)).json();
    assert.equal(first.providers.openMeteo.status, "live");
    await flush();
    const second = await fetch(url);
    assert.equal(second.headers.get("cache-control"), ROAD_RISK_CACHE_CONTROL);
    assert.equal((await second.json()).providers.gdelt.status, "live");
  });
});

describe("dev server", () => {
  let server;
  let baseUrl;

  before(async () => {
    const roadRisk = createRoadRiskHandler({ getSnapshot: async () => snapshot });
    server = createApp({ roadRisk }).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  it("serves the page, the modules and both API routes", async () => {
    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Autonomy Ops · Supervision console<\/title>/);

    const main = await fetch(`${baseUrl}/js/main.js`);
    assert.equal(main.status, 200);
    assert.match(main.headers.get("content-type"), /javascript/);

    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal((await health.json()).ok, true);

    const risk = await fetch(`${baseUrl}/api/road-risk`);
    assert.equal(risk.headers.get("cache-control"), ROAD_RISK_CACHE_CONTROL);
    assert.deepEqual(await risk.json(), snapshot);
  });
});
