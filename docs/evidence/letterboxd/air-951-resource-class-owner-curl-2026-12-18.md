# AIR-951 owner-run live probe: Diary challenged, Watchlist open — 18 December 2026

**Status:** dated evidence, supplied by the Product Owner. It is an observation, not an authorization: it switches nothing on. `resource_isolation` stays `off` until a separate owner operation.

## What was observed

Two plain `curl` requests were run by the Product Owner from their own machine, identical headers (`User-Agent: Mozilla/5.0 (compatible; WatchlistAirtime/1.0)`, `Accept: text/html`, `Accept-Language: en-US,en;q=0.9`), 44 seconds apart. The account name is the Product Owner's and is not recorded here.

| Time (UTC) | Resource | Answer |
|---|---|---|
| 2026-12-18 16:53:01 | `/<user>/diary/` | `HTTP/2 403`, `cf-mitigated: challenge`, `server: cloudflare`, `content-type: text/html`, 5,244 bytes (Cloudflare challenge page) |
| 2026-12-18 16:53:45 | `/<user>/watchlist/` | `HTTP/2 200`, `content-type: text/html;charset=utf-8`, normal page (CSRF cookie set, `cache-control: no-store`) |

## What it shows

- **At 16:53 UTC the Diary page was challenged and the Watchlist page was served.** The Diary page was answered with a header-announced Cloudflare challenge on the first request; the Watchlist page of the same account, 44 seconds later, was served normally. This is the shape of case ADR 0260 isolates (a Diary challenge while the Watchlist is genuine), observed at one moment from the owner's client.
- **The Diary answer is a plain header challenge.** `cf-mitigated: challenge` with HTTP 403 is the header shape the coordinator treats as a plain challenge when there is also no `Retry-After` and no 429; the full header listing the owner supplied for the Diary request contains no `Retry-After` header, and the sync passes no body to the check (`html: ''`) (`isChallenge`, `plainChallenge` in `src/upstream-cooldown.js`), so with the switch `on` in `enforce` it would write the `letterboxd:diary` class row and not the general row. It is not a bare 403, which would stay general.
- **Consistent with the sync's latest record, not proof of its history.** The latest production Diary run (slot 18 Dec 16:30 Madrid, closed 15:31:12 UTC) stopped with `challenge_page_1` and 0 pages, with the Watchlist `rate_limited` / `upstream_cooldown` under the general `letterboxd` cooldown; source: the read-only IPTV MCP `ratings_sync_status` read taken at 2026-12-18T16:32:42Z (`readAt`), 0 production writes. The sibling report records the slots 16 Dec 16:30 to 18 Dec 10:30 the same way (eight slots, challenge-triggered cooldown skips). The 14 Dec 22:30 slot was a genuine success; this note does not extend the observation beyond those facts.

## Limits

- Two requests from one client and one moment: a live sample, not a time series. It says nothing about the Worker's egress addresses, which may be treated differently by Letterboxd.
- It does not prove the Watchlist would also succeed from the Worker; the first natural slot after a switch-on would show it.
- The evaluator report of the same day (`air-951-resource-class-passive-report-2026-12-18.md`) stays `insufficient` on the historical export; this note is additional, independent evidence and does not change that report.
- Reference for a switch-on operation: this document (dated 2026-12-18).
