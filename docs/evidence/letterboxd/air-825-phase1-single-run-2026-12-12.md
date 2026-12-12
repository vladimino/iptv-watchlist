# AIR-825: single Phase 1 reverse verification run (2026-12-12)

Status: one operator submission, read/classify only. No import, no Phase 2, no recognizer, no flag, Task, Access or schema change. Values below are sanitized; no token, header or credential is recorded.

## Authorization and delivery

- Owner GO 2026-12-12 19:25 Madrid (18:25 UTC) for the exact envelope `{phase: 'phase1', ids: ['27205', '603', '128876'], pinDigest: 'P0.515d4c82e7d6d35e9f95961b56b5647b', expiresAt: '2026-12-12T21:00:00.000Z'}`.
- Delivered by PR #1473 (main `778d9b9`), exact-head CI and `Deploy to Cloudflare` succeeded (run 49013867739); serving version confirmed by the Controller.
- Fresh exact preview immediately before the send: `executable=true`, `refusal=null`, `committed=false`, pinDigest unchanged.

## The run (19:20:56 to 19:21:03 UTC, one submission, no retry)

| TMDB id | Outcome | Detail |
|---|---|---|
| 27205 | `classified`, state `unresolved`, reason `not_a_landing`, stop | Exact search page: HTTP 200, 87,609 body bytes, complete markup, `candidateCount` 0, no next page, capture `complete`. Requests: 1 preflight read, 1 search, 0 shortlink, 0 film, 0 TMDB import. |
| 603 | `not_attempted` (`after_stop`) | 0 requests. |
| 128876 | `not_attempted` (`after_stop`) | 0 requests. Zero-result control `unavailable` (`control_not_attempted`). |

Totals: 1 Letterboxd request (search), 0 TMDB requests, 0 imports.

## Readback (19:21:14 UTC, preview, no write)

All pins equal the approved set: schema 73, upstream `enforce`, `cooldownUntil` null (no cooldown write, as no transport-failure signal was sent), `watchlistDue` false, no live Sync slot, Sync `cloudflare`/epoch 1/no quarantine, Watchlist `d1` generation 3 open, Ratings `idle`, admission `d1` generation 2.

## Interpretation and limits

The first id stopped the composition under the STOP rule (the answer was not a landing page). This is a classification of one search response, not proof of absence of the film and not evidence for the other two ids. The zero-result control was not reached, so no conclusion about the control can be drawn. The grant is returned to `null` by the cleanup delivery regardless of this outcome; further verification needs a new reviewed envelope and GO.
