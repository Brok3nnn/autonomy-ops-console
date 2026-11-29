# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Each provider's last good reading is kept in the Vercel Runtime Cache for 6 hours. A cold function instance serves it at once as `cached`, with its age, instead of starting empty. Needs the new dependency `@vercel/functions`; the dev server uses an in-memory store.
- `/api/road-risk` reports a provider as `pending` while its first request is in flight, and every provider has a `refreshing` flag. A response with a provider that is still loading or refreshing is sent with `Cache-Control: no-store`, so the CDN does not keep it.

### Fixed

- The news and incident inputs of the road danger index get a reading. GDELT took 18 to 28 s to answer in our measurements, and every request was aborted after 2.5 s, so both inputs always read "unavailable · timed out". GDELT is now requested in the background with a 45 s timeout (`waitUntil` keeps the Vercel function running, `vercel.json` allows it 60 s), and `/api/road-risk` answers without waiting for it.
- Requests to GDELT no longer fail after 10 s. Its TLS handshake alone took 10 to 16 s, longer than the fixed connect timeout of Node's `fetch`, so the feed now uses `node:https`.
- The danger gauge's colour zones now change at 45 and 75, like the Stable, Watch closely and Emergency profile labels.
- Transmission node actions no longer create road signals in Area Approval. Node ids are now TX-1 to TX-4, so they no longer match the zone codes A-01 to A-04.
- The test suite passes on Node.js 22. The upstream-timeout test is no longer cancelled before its timer fires.

### Changed

- The road danger panel shows a pending input as "loading (the source can take about 20 s)" instead of "unavailable · timed out", and a cached one with its age ("updated 12 min ago"). While the server is still loading or refreshing a provider, the page asks again after 20 s, at most four times in a row, so the reading appears without a reload. The index line always says how many inputs it is based on.
- Node.js 22 or newer is required, because Node.js 20 is end-of-life. CI runs on Node 22 and 24.
- The header says the fleet is simulated, and Area Approval signals show their source as simulated. Simulated weather signals no longer name Open-Meteo as their source.
- The map credits the Austria boundary (geoBoundaries / BEV, CC BY-SA 2.0), and the README states the licence of each data file.
- The road danger panel links to Open-Meteo and gives the refresh interval.
- Transmission bandwidth is shown in Gbit/s.
- ESLint 10 replaces ESLint 9, which is no longer supported.
- The left sidebar lists what the console itself does (Console Tools) instead of an Authority Scope list.

## [1.0.0] - 2026-11-26

### Added

- First public release of the Autonomy Ops supervision console: Live Operations, Area Approval, Incident Handling and Transmission Health views over a simulated fleet of 100 vehicles on 17 Austrian road corridors.
- Road-risk feed (`/api/road-risk`) from Open-Meteo and GDELT with per-provider status (live, cached, unavailable), short timeouts, backoff that honours `429` and `Retry-After`, and CDN cache headers.
- Pre-computed OSRM route cache for all corridors and `npm run routes:fetch` to rebuild it.
- Unit tests with `node:test`, ESLint, Prettier and a GitHub Actions workflow.

[Unreleased]: https://github.com/Brok3nnn/autonomy-ops-console/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/Brok3nnn/autonomy-ops-console/releases/tag/v1.0.0
