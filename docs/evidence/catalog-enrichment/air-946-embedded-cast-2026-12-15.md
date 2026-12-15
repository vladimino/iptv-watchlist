# AIR-946 O3c — embedded cast read — 15 Dec 2026

Offline. The reader on `main` is unchanged. SQLite 3.45.1. `d1Standin` `rowStats.read` counts rows the stand-in returns. It is not billed `rows_read` and not a Cloudflare isolate peak. The stand-in runs each statement before the next fetch continues, so three overlapping route calls are not an isolate concurrency measurement. No heap threshold is asserted.

## Rejected set statement

Candidate `0a04f45e` replaced eight runs of `CREDIT_SELECTION_SQL` with one correlated `rowid IN (SELECT rowid … LIMIT n)` statement and rewrote the count as `json_each LEFT JOIN`. Compared with the current `(film_id, role, source_ordinal)` index and again after `migrations/staged/film-person-credit-record-rank.sql`, eight selections cost 12,644 VM steps at 3 credits per Film and the set statement costs 19,734. At 200 credits the selections tie because the name-fact subqueries dominate, and the new count is about twice the existing `IN` count (12,995 versus 25,783). That statement is not in the tree.

## Populated Finds, core

`tests/watchlist-routes.mjs` offers `tmdb_91` off the Watchlist, with a discovery show inside the window and a current forecast. Both modes return that id. Legacy directors stay `actor/old` / `Legacy` and actors stay `actor/old2` / `Stored`. Canonical directors are holder `person:keep`, name `Анна`; actors are empty because that Film has no actor credit. Legacy: 102 statements, 30 returned rows, 0 credit statements. Canonical: 135 statements, 31 returned rows, 1 credit statement.

## Cohort with a real credit, nightly

`arrange({typed:true, cohort:400})` publishes one snapshot. 400 is inside `pendingCap` 500. A single snapshot cannot admit 1,100 new ids, and this run does not mark pending rows resolved to get past that cap. Each cohort Film gets one legacy director credit for `person:cohort`, with the alias `Когорта`. One run, `IPTV_TEST_SUITE=non-functional`.

| mode | route | films | statements | returned rows | credit statements | `c0` directors |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| canonical | `/api/programme` | 402 | 664 | 7,563 | 402 | holder `person:cohort`, name `Когорта` |
| canonical | `/api/watchlist` | 402 | 655 | 7,477 | 401 | the same holder and name |
| legacy | `/api/programme` | 402 | — | — | 0 | `[]` |

The same three routes called together on the canonical database return 200, 200 and 200. Programme again reads 402 credit statements and 7,563 rows. Finds on this snapshot returns 0 films and 0 credit statements (2,243 rows for the rest of the route). The same offer is nonempty on the small fixture above. The cohort measurement does not use the empty Finds result as evidence about cast cost.

Copying the database and creating the staged rank index leaves programme at 664 statements and 7,563 returned rows, and `c0` still resolves to `person:cohort`. Returned rows do not show a saving from that index on a one-credit cast. The index package is unchanged.

## Recommendation

Keep the per-film read. The rejected set statement costs more VM steps on a small cast. On 400 Films with one credit each, the canonical programme issues one credit statement per Film and returns 7,563 rows. That is the cast work. Batching it is not justified by the earlier VM-step comparison, and the staged index does not reduce the returned rows. `person_reader.ready` stays false.
