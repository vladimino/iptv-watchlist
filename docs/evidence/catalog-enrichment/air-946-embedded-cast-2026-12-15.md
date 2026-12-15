# AIR-946 O3c — embedded cast read — 15 Dec 2026

Offline. The reader on `main` is unchanged. SQLite 3.45.1. `d1Standin` `rowStats.read` counts rows the stand-in returns. It is not billed `rows_read` and not a Cloudflare isolate peak. The stand-in runs each statement before the next fetch continues, so three overlapping route calls are not an isolate concurrency measurement. No heap threshold is asserted.

## Rejected set statement

Candidate `0a04f45e` replaced eight runs of `CREDIT_SELECTION_SQL` with one correlated `rowid IN (SELECT rowid … LIMIT n)` statement and rewrote the count as `json_each LEFT JOIN`. Compared with the current `(film_id, role, source_ordinal)` index and again after `migrations/staged/film-person-credit-record-rank.sql`, eight selections cost 12,644 VM steps at 3 credits per Film and the set statement costs 19,734. At 200 credits the selections tie because the name-fact subqueries dominate, and the new count is about twice the existing `IN` count (12,995 versus 25,783). That statement is not in the tree.

## Populated Finds, core

`tests/watchlist-routes.mjs` offers `tmdb_91` off the Watchlist, with a discovery show inside the window and a current forecast. Both modes return that id. Legacy directors stay `actor/old` / `Legacy` and actors stay `actor/old2` / `Stored`. Canonical directors are holder `person:keep`, name `Анна`; actors are empty because that Film has no actor credit. Legacy: 102 statements, 30 returned rows, 0 credit statements. Canonical: 135 statements, 31 returned rows, 1 credit statement.

## 1,102-film list, nightly

`arrange({cohort:400, storedCast:true})` publishes the first snapshot. `Watchlist.settleAdmission` then marks those pending rows resolved, and two further `publishSnapshot` calls add 500 and then 200 ids. That is the admission cap of 500 outstanding rows, not a cap on Watchlist size (`maxFilms` is 5,000). No pending row is updated by hand. Films `c400`–`c1099` get the same external ids the fixture gives the first 400. Each Film has a director and an actor drawn from four people. `c0` alternates to `person:d0` and `person:a0`. `film:tmdb:1001` also has twelve further actor rows so the rank-index probe is not a one-row cast. One run, `IPTV_TEST_SUITE=non-functional`, commit measurement below.

| mode | route | films | statements | returned rows | credit statements | cast checked |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| canonical | `/api/programme` | 1,102 | 18,398 | 45,189 | 1,102 | `c0` director `person:d0` / `Режиссёр 0`, actor `person:a0` / `Актёр 0` |
| canonical | `/api/watchlist` | 1,102 | — | 45,102 | 1,101 | the same two holders |
| canonical | `/api/catalog/available` | 1 | — | 30,311 | 1 | `tmdb_91` director `person:d0`, actor `person:a0` |
| legacy | `/api/programme` | 1,102 | — | 29,451 | 0 | `c0` stored `stored-d0` / `Stored director 0` and `stored-a0` / `Stored actor 0` |
| legacy | `/api/watchlist` | 1,102 | — | 29,375 | 0 | the same stored roles |
| legacy | `/api/catalog/available` | 1 | — | 28,883 | 0 | `tmdb_91` stored `actor/old` / `Legacy` and `actor/old2` / `Stored` |

The same six calls issued together, canonical three then legacy three, all return 200 and the same holders and stored roles. `process.memoryUsage().heapUsed` after the canonical programme call was 135,868,816 bytes. That is this Node process after the call, not a sampled peak and not a Cloudflare isolate limit.

`CREDIT_SELECTION_SQL` for `film:tmdb:1001` (the multi-credit Film) costs 4,540 VM steps on the current index and 4,109 after `film_person_credit_record_by_rank` is created on a copy. The programme route still returns 45,189 rows and 18,398 statements either way. Returned rows are not VM steps. The index trims that one statement by about a tenth. It does not change how many times the route asks.

The earlier 400-film point, one shared director and no Finds fingerprint, was 402 credit statements and 7,563 returned rows. It is not this measurement.

## Recommendation

Keep the per-film read. The rejected set statement costs more VM steps on a small cast (19,734 against 12,644). On 1,102 Films with a director and an actor, canonical programme issues one credit statement per Film. The staged rank index saves VM steps on a wider cast and does not remove those statements. `person_reader.ready` stays false.

