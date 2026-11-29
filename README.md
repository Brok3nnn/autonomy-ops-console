# Autonomy Ops Console

A browser-based supervision console for automated-driving trials in Austria: a simulated fleet on real roads, with a road-risk index built from live public weather and news data.

Working prototype of a five-student team project in WU Vienna's Venture Building course (summer semester 2026).

[![CI](https://github.com/Brok3nnn/autonomy-ops-console/actions/workflows/ci.yml/badge.svg)](https://github.com/Brok3nnn/autonomy-ops-console/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](package.json)

**Live demo:** https://autonomy-ops-console.vercel.app

**Quick start** (Node.js 22 or newer, no API keys):

```bash
git clone https://github.com/Brok3nnn/autonomy-ops-console.git && cd autonomy-ops-console
npm ci
npm run dev   # then open http://localhost:3000
```

![The Live Operations view: 100 simulated vehicles on Austrian roads, the emergency list on the left, and the road danger panel with its three inputs on the right](docs/screenshot.jpg)

## Overview

This is a **concept prototype**. The vehicles, their alerts and the infrastructure telemetry are simulated; the roads, the country boundary, the weather and the news are real public data. Nothing connects to a real vehicle.

Features:

- **Live Operations.** 100 simulated vehicles drive along 17 road corridors on real Austrian roads (MapLibre GL map with OpenFreeMap tiles). Each vehicle is Good, Warning or Emergency. A vehicle that enters Emergency stops and stays stopped until an operator resumes it from the emergency card; the card also logs 112 calls, roadside dispatch and fleet alerts.
- **Road danger index.** A gauge and three inputs (weather severity, news pulse, road incident load) from Open-Meteo and GDELT. Every input shows its provider status instead of a silent fallback number: live with its time, cached with its age, loading, or unavailable with the reason and the retry time.
- **Area Approval.** Road segments coloured by operator decision and risk, with simulated hazard spans. Operators can block a segment; vehicles on it are rerouted over the remaining network.
- **Incident Handling.** One row per vehicle in Emergency or Warning state, Emergency first, with expandable details and actions.
- **Transmission Health.** Simulated relay nodes with throughput and link telemetry, the vehicles nearest to each node, and remote actions (power cycle, cache purge, traffic reroute).

## Architecture

```mermaid
flowchart LR
  subgraph browser["Browser: public/js (ES modules, no build step)"]
    main["main.js and controller.js"]
    views["views/: live operations, area approval, incidents, transmission"]
    sim["fleet.js and lib/: simulation, geometry, risk maths"]
    poll["risk-feed.js: polls every 5 min, every 20 s while a source loads"]
    mapjs["map.js: MapLibre GL JS"]
  end
  main --> views
  main --> sim
  main --> poll
  main --> mapjs
  main -->|"data/osrm-routes.json, data/austria-boundary.json"| data["Static data"]
  poll -->|"GET /api/road-risk"| api["api/road-risk.js on Vercel or dev-server.js locally"]
  api --> feed["lib/road-risk.js: cache, background refresh, backoff, provider status"]
  feed <-->|"last good readings"| store["Vercel Runtime Cache, or memory in the dev server"]
  feed -->|"current weather"| meteo["Open-Meteo"]
  feed -->|"article list"| gdelt["GDELT DOC API"]
  mapjs -->|"style and vector tiles"| ofm["OpenFreeMap"]
  data -.->|"built once by scripts/fetch-routes.js"| osrm["OSRM (FOSSGIS)"]
```

The front end is plain HTML, CSS and native ES modules served from `public/`. Pure logic (geometry, routing, vehicle state, risk maths, signal generation) lives in DOM-free modules under `public/js/lib/` and is unit-tested in Node. The only server code is the road-risk feed in `lib/`, exposed as a Vercel function in `api/` and mounted by a small Express server for local runs. The same feed and handler code runs in both places; only the Vercel function adds `waitUntil` and the Runtime Cache.

## How it works

### Road-risk feed

[`lib/road-risk.js`](lib/road-risk.js) turns two public sources into three 0–100 scores:

- **Weather** (Open-Meteo, current conditions in Vienna, Graz, Salzburg, Innsbruck, Klagenfurt and Linz). Per city:
  `clamp(8 + wind + wet + temperature + code, 0, 100)` where
  `wind = clamp((wind_speed_10m − 18) × 2.1, 0, 36)`,
  `wet = clamp((precipitation + 0.9 × rain + 1.3 × snowfall) × 12, 0, 36)`,
  `temperature` is 18 at ≤ −7 °C, 10 at ≤ −1 °C, 16 at ≥ 35 °C, 10 at ≥ 30 °C and 0 otherwise, and
  `code` maps the WMO weather code: clear 0, mainly clear 5, overcast or fog 12, drizzle or rain 18, freezing rain 28, snow 32, thunderstorm 40, other 10, missing 8.
  The weather score is the rounded mean over the six cities.
- **News** and **incidents** (GDELT, up to 50 articles for `austria (traffic OR road OR accident OR closure OR weather)`):
  `news = round(clamp(12 + 0.9 × articles + 1.2 × recent + 1.5 × weatherMentions, 8, 95))` and
  `incidents = round(clamp(10 + 3 × incidentMentions + 1.4 × recent, 8, 98))`,
  where `recent` counts articles seen in the last 72 hours and the mentions count titles containing weather or incident keywords (English plus a few German terms). An empty result scores 16 and 12.

The browser combines the available inputs in [`public/js/lib/risk.js`](public/js/lib/risk.js):

```
overall = round( Σ wᵢ × scoreᵢ / Σ wᵢ )   over the inputs that are available
weights: weather 0.34, news 0.28, incidents 0.38   (they sum to 1)
bands:   < 45 Stable, 45–74 Watch closely, ≥ 75 Emergency profile
```

When an input is unavailable or still loading, its weight drops out and the panel says so ("Based on 1 of 3 inputs, 2 loading"). The scores are heuristics for a demo, not a validated risk model.

### Reliability design

The two sources behave very differently. Open-Meteo answered in about 0.1 s in our runs. GDELT took 15 to 28 s per request when we measured it on 2026-11-29 (10 to 16 s of that for the TLS handshake alone) and sometimes answers `429`. The feed is built around that:

- **A request never waits for GDELT.** `GET /api/road-risk` waits for Open-Meteo, at most 2.5 s, and answers with the freshest GDELT value it has: from memory, else from the shared store, else it reports the provider as `pending`. A missing or expired GDELT value is refreshed in the background with its own 45 s timeout. On Vercel, [`waitUntil`](api/road-risk.js) keeps the function running after the response has been sent, and [`vercel.json`](vercel.json) allows the function 60 s.
- **Shared store.** Function instances do not share memory, so two things are kept in the Vercel Runtime Cache. Each provider's last good reading stays there for 6 hours: a cold instance serves it at once as `cached`, with its age, and does not call an upstream that another instance refreshed within the refresh interval. An attempt record tells the other instances that a GDELT request is in flight, and after a failure when the retry is due, so that they neither ask GDELT at the same moment nor right after a rate limit. A store that fails or takes longer than 0.5 s counts as a miss. The dev server uses an in-memory store, the tests use fakes.
- **Per-provider cache.** Each provider keeps its value in memory with its own refresh interval (Open-Meteo 10 min, GDELT 15 min). Concurrent requests share one upstream call.
- **Backoff.** After a failure a provider is not called again for 1, 2, 4 … up to 30 minutes. A `429` or `503` with `Retry-After` (seconds or HTTP date) waits at least that long. GDELT's plain-text rate-limit notice, which sometimes arrives with HTTP 200, counts as a rate limit. The page never forces a refresh, and the backoff is shared through the store, so GDELT gets at most one request per minute.
- **CDN caching.** A complete response is sent with `Cache-Control: public, s-maxage=600, stale-while-revalidate=3600`, so on Vercel the function runs at most about once per 10 minutes per region. A response in which a provider is still `pending` or `refreshing` is sent with `no-store`, because a better one follows within seconds. A response with a failed provider is cached only until its retry is due (`s-maxage` is the time left), so that the next request reaches the function and starts the retry.
- **Polling.** The browser polls the normal URL every 5 minutes. While a provider is `pending` or `refreshing` it asks again after 20 s, at most four times in a row, so the reading appears without a reload. After a failed upstream request it asks again when the retry is due ([`public/js/risk-feed.js`](public/js/risk-feed.js)).
- **No `fetch` for upstream requests.** Node's `fetch` gives up when connecting takes longer than 10 s, and that limit cannot be changed without the `undici` package. GDELT's TLS handshake took longer than that, so the feed uses a small GET helper on `node:https` whose only limit is the caller's timeout.
- **Degraded states.** A provider is `live` (value within its refresh interval), `cached` (older last good value, at most 6 hours), `pending` (no value yet, first request in flight) or `unavailable` (no value, last request failed). `refreshing` tells that a request is in flight. Every provider entry also carries `updatedAt`, `checkedAt`, `retryAt` and an `error` code (`timeout`, `rate-limited`, `network-error`, `invalid-response`, `http-<status>`). The panel shows each state as it is: "loading (the source can take about 20 s)", "cached · updated 12 min ago", or "unavailable" with the reason and the retry time.

Example: the first response of a new deployment whose store was empty, sent with `no-store`.

```json
{
  "generatedAt": "2026-11-29T18:24:09.392Z",
  "signals": {
    "weather": { "score": 28, "provider": "openMeteo" },
    "news": { "score": null, "provider": "gdelt" },
    "incidents": { "score": null, "provider": "gdelt" }
  },
  "providers": {
    "openMeteo": {
      "name": "Open-Meteo",
      "status": "live",
      "refreshing": false,
      "updatedAt": "2026-11-29T18:24:09.389Z",
      "checkedAt": "2026-11-29T18:24:09.322Z",
      "retryAt": null,
      "error": null
    },
    "gdelt": {
      "name": "GDELT",
      "status": "pending",
      "refreshing": true,
      "updatedAt": null,
      "checkedAt": "2026-11-29T18:24:09.329Z",
      "retryAt": null,
      "error": null
    }
  }
}
```

The next request, 19 s later, returned `news` 71 and `incidents` 50 with GDELT `live` and `updatedAt` `2026-11-29T18:24:27.494Z`. A later deployment started with that reading from the store: its first response reported GDELT as `cached` and `refreshing`.

### Road network and fleet

- [`public/js/config.js`](public/js/config.js) defines 33 city nodes and 17 corridors. Their geometry comes from `public/data/osrm-routes.json`, a cache built once with [`scripts/fetch-routes.js`](scripts/fetch-routes.js). The app never calls a routing server.
- [`public/js/lib/corridors.js`](public/js/lib/corridors.js) checks each route against the Austria boundary, splits corridors where they pass other cities (so the network has junctions) and runs Dijkstra for detours when an operator blocks a segment.
- [`public/js/lib/vehicle-state.js`](public/js/lib/vehicle-state.js) holds the vehicle state machine: health from corridor status and telemetry alert, the emergency latch, and the operator release.
- [`public/js/lib/authority.js`](public/js/lib/authority.js) generates the Area Approval hazard signals. They are simulated but deterministic: a string hash of the corridor id and the current 15-minute bucket fixes their position, age and text, so the map does not flicker between renders.

## Design decisions and trade-offs

- **No build step.** Native ES modules keep the repository deployable as static files plus two functions. The cost is about twenty small module requests on first load, which HTTP/2 handles well, and no TypeScript (JSDoc comments document the shapes instead).
- **Pre-computed routes.** The public OSRM servers allow at most one request per second and no heavy use. Shipping a route cache of about 870 KB avoids every visitor triggering routing requests, and makes start-up deterministic.
- **Background refresh instead of a scheduled job.** A request starts the GDELT refresh and `waitUntil` lets it finish after the response. This needs no cron job and causes no upstream traffic while nobody uses the demo. The cost is that the first visitor after a long pause sees the two GDELT inputs as loading for about 20 s.
- **Runtime Cache instead of a database.** Memory plus the platform's key-value cache needs no infrastructure and no credentials. The cache is per region and may evict entries, which is acceptable for a reading that can be fetched again. Its reads and writes are not atomic: two instances that start within the same few milliseconds can still both ask GDELT.
- **Honest degraded states.** The panel never invents a reading. The simulated Area Approval signals still need numbers, so they use a neutral baseline for missing inputs; that baseline is never displayed as a reading.
- **One handler, two hosts.** The handlers in [`lib/http.js`](lib/http.js) use only Node's core request/response API, so Vercel and Express run identical code. What differs per host is injected into the feed: the store and the function that keeps background work alive. The local server is called `dev-server.js` so that Vercel does not auto-detect an Express app.

## Tech stack

- HTML, CSS and JavaScript (ES modules), no framework, no bundler
- [MapLibre GL JS](https://maplibre.org/) 4.7.1 with [OpenFreeMap](https://openfreemap.org/) tiles
- Node.js (>= 22): Vercel functions with [`@vercel/functions`](https://www.npmjs.com/package/@vercel/functions) (`waitUntil`, Runtime Cache), [Express](https://expressjs.com/) 5 for local runs
- `node:test` for tests, ESLint 10 (flat config) and Prettier 3, GitHub Actions on Node 22 and 24

## Getting started

Requirements: Node.js 22 or newer and npm. No API keys are needed.

```bash
git clone https://github.com/Brok3nnn/autonomy-ops-console.git
cd autonomy-ops-console
npm ci
npm run dev
```

Open http://localhost:3000. `npm run dev` restarts the server when server files change; `npm start` runs it without watching.

### Deploy to Vercel

1. Push the repository to GitHub and import it in Vercel (or run `vercel deploy` with the [Vercel CLI](https://vercel.com/docs/cli)).
2. Keep the defaults: no framework is detected (preset "Other"), there is no build command, static files are served from `public/` and every file in `api/` becomes a function. If Vercel suggests a framework, choose "Other".
3. No environment variables are required. The Runtime Cache needs no setup, and [`vercel.json`](vercel.json) only sets the 60 s limit of the road-risk function.

## Configuration

| Setting | Where                | Default | Purpose                          |
| ------- | -------------------- | ------- | -------------------------------- |
| `PORT`  | environment variable | `3000`  | Port of the local Express server |

The feed's timeouts, refresh intervals, maximum staleness and backoff live in `DEFAULT_OPTIONS` in [`lib/road-risk.js`](lib/road-risk.js). There are no secrets, so the repository has no `.env.example`.

To rebuild the route cache (17 requests, one per 1.1 seconds, to the public OSRM servers):

```bash
npm run routes:fetch            # all corridors
npm run routes:fetch -- c12 c14 # selected corridors
```

## Testing and quality checks

```bash
npm test               # node:test, 85 tests, no network access
npm run test:coverage  # the same with coverage (96.10 % of lines in the loaded modules)
npm run lint           # ESLint
npm run format:check   # Prettier
npm run check          # all of the above, as in CI
```

The tests cover the risk maths, the weather-code mapping and GDELT parsing; the feed with a fake fetch, a fake clock and a fake store (pending and background refresh, caching, backoff and `Retry-After`, store hits on a cold feed, two feeds that share a request and a backoff, a failing store); the `node:https` helper against a local server; the HTTP handlers with their cache headers, the Vercel function and the dev server; and the DOM-free client logic (geometry, corridor network, detours, vehicle state machine, risk panel model and polling, signal generation). The view and map modules that touch the DOM are not unit-tested; we checked them in headless Chrome, including that keyboard focus survives re-renders.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs `npm run check` on Node 22 and 24 for every push and pull request to `main`.

## Project structure

```
.
├── .github/          CI workflow, Dependabot, issue and pull request templates
├── api/              Vercel functions: health.js, road-risk.js
├── docs/             README screenshot
├── lib/              Server code shared by api/ and the dev server: road-risk feed, HTTP handlers
├── public/           Static site, deployed as is
│   ├── data/         Austria boundary and OSRM route cache (JSON)
│   ├── js/           Browser modules: main, controller, map, fleet, risk feed, views/, lib/
│   ├── favicon.svg   Browser tab icon
│   ├── index.html    Page markup
│   └── styles.css    All styles
├── scripts/          fetch-routes.js: rebuilds the route cache from OSRM
├── test/             node:test suites
├── dev-server.js     Express server for local runs
├── eslint.config.js  ESLint flat config
├── package.json      Scripts and dependencies
└── vercel.json       Time limit of the road-risk function on Vercel
```

## Status and limitations

- **Concept prototype.** The fleet, alerts, emergencies, incident data, Area Approval signals and transmission telemetry are simulated in the browser. Operator actions only change local state and reset on reload.
- **No authentication** and no persistence. Do not put it in front of anything real.
- **Public, rate-limited upstreams.** GDELT is slow and sometimes answers `429`. After six hours without a successful refresh, the next visitor sees the news and incident inputs as loading for about 20 s, and when GDELT refuses the request they are unavailable until the retry. Open-Meteo's free API is meant for non-commercial use. The Runtime Cache is per region and may evict entries; the dev server's store is lost on restart.
- **Heuristic scores.** The weights and thresholds of the index were chosen for the demo and are not validated.
- **Layout.** Designed for desktop screens; the Incident Handling and Transmission Health views are not optimised for phones.

## Roadmap

Planned, not implemented:

- End-to-end smoke test in a headless browser in CI.
- Server-side audit log for operator decisions.
- An official Austrian traffic source for the incident input, if its licence allows it.
- Keyboard and screen-reader pass for the map views.

## Data sources and attribution

- **Map tiles and style:** [OpenFreeMap](https://openfreemap.org/) (Liberty style), [OpenMapTiles](https://openmaptiles.org/) schema, map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright). The attribution is shown on the map.
- **Routes:** © OpenStreetMap contributors ([ODbL](https://opendatacommons.org/licenses/odbl/)), computed with the public OSRM servers [routing.openstreetmap.de](https://routing.openstreetmap.de/) (operated by FOSSGIS) and router.project-osrm.org (OSRM demo server sponsored by FOSSGIS). Their usage policies allow at most one request per second and no heavy use; the route cache exists so that the app never calls them at runtime. The current cache was generated from routing.openstreetmap.de on 2026-11-26.
- **Austria boundary:** [geoBoundaries](https://www.geoboundaries.org/) gbOpen AUT ADM0 (`AUT-ADM0-79767133`), derived from data of the Austrian Federal Office of Metrology and Surveying (BEV). geoBoundaries lists it under [CC BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/). The file here is a simplified version, so it stays under CC BY-SA 2.0. The attribution is shown on the map.
- **Weather:** [Open-Meteo](https://open-meteo.com/) (CC BY 4.0).
- **News:** [The GDELT Project](https://www.gdeltproject.org/) (DOC 2.0 API).
- **Fonts:** Manrope and IBM Plex Mono, served via [Bunny Fonts](https://fonts.bunny.net/) (bunny.net).
- **MapLibre GL JS** (BSD-3-Clause), version 4.7.1, loaded from unpkg with a pinned version and a Subresource Integrity hash.

## License

The code is [MIT](LICENSE) © 2026 Balint Vitan. The data files in `public/data/` keep their own licences: the route cache is © OpenStreetMap contributors under the [ODbL](https://opendatacommons.org/licenses/odbl/), and the Austria boundary is under [CC BY-SA 2.0](https://creativecommons.org/licenses/by-sa/2.0/). See [Data sources and attribution](#data-sources-and-attribution).

## About

We are a team of five students. We built this console as the working prototype of our project in WU Vienna's Venture Building course (summer semester 2026), with AI-assisted tooling. The public Git history starts from a single squashed commit that we made for publishing; the development history before it is not in this repository. Maintained by [Balint Vitan](https://github.com/Brok3nnn).
