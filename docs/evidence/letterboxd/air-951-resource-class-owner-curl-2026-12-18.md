# AIR-951 owner-run live probe: Diary challenged, Watchlist open — 18 December 2026

**Status:** dated evidence, supplied by the Product Owner. It is an observation, not an authorization: it switches nothing on. `resource_isolation` stays `off` until a separate owner operation.

## What was observed

Two plain `curl` requests were run by the Product Owner from their own machine, identical headers (`User-Agent: Mozilla/5.0 (compatible; WatchlistAirtime/1.0)`, `Accept: text/html`, `Accept-Language: en-US,en;q=0.9`), a few seconds apart. The account name is the Product Owner's and is not recorded here.

| Time (UTC) | Resource | Answer |
|---|---|---|
| 2026-12-18 16:53:01 | `/<user>/diary/` | `HTTP/2 403`, `cf-mitigated: challenge`, `server: cloudflare`, `content-type: text/html`, 5,244 bytes (Cloudflare challenge page) |
| 2026-12-18 16:53:45 | `/<user>/watchlist/` | `HTTP/2 200`, `content-type: text/html;charset=utf-8`, normal page (CSRF cookie set, `cache-control: no-store`) |

## What it shows

- **Diary and Watchlist are challenged independently right now.** The Diary page is answered with a header-announced Cloudflare challenge on the first request; the Watchlist page of the same account, 44 seconds later, is served normally. This is the directional case ADR 0260 isolates: a Diary challenge while the Watchlist is genuine.
- **The Diary answer is a plain header challenge.** `cf-mitigated: challenge` with HTTP 403 and no `Retry-After` is exactly what the coordinator treats as a plain challenge (`isChallenge`, `plainChallenge` in `src/upstream-cooldown.js`), so with the switch `on` in `enforce` it would write the `letterboxd:diary` class row and not the general row. It is not a bare 403, which would stay general.
- **It matches the sync's own record.** The production runs since 14 December stop with `challenge_page_1` (0 Diary pages), i.e. the challenge on the first Diary page, and the Watchlist is skipped only because the general `letterboxd` cooldown blocks it.

## Limits

- Two requests from one client and one moment: a live sample, not a time series. It says nothing about the Worker's egress addresses, which may be treated differently by Letterboxd.
- It does not prove the Watchlist would also succeed from the Worker; the first natural slot after a switch-on would show it.
- The evaluator report of the same day (`air-951-resource-class-passive-report-2026-12-18.md`) stays `insufficient` on the historical export; this note is additional, independent evidence and does not change that report.
- Reference for a switch-on operation: this document (dated 2026-12-18).
