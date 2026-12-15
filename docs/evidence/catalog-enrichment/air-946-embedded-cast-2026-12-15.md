# AIR-946 O3c — embedded cast read — 15 Dec 2026

Offline. The reader on `main` is unchanged. SQLite 3.45.1. `d1Standin` `rowStats.read` counts rows the stand-in returns. It is not billed `rows_read` and not a Cloudflare isolate peak. The stand-in runs each statement before the next fetch continues, so three overlapping route calls are not an isolate concurrency measurement. No heap threshold is asserted.

## Rejected set statement

Candidate `0a04f45e` replaced eight runs of `CREDIT_SELECTION_SQL` with one correlated `rowid IN (SELECT rowid … LIMIT n)` statement and rewrote the count as `json_each LEFT JOIN`. Compared with the current `(film_id, role, source_ordinal)` index and again after `migrations/staged/film-person-credit-record-rank.sql`, eight selections cost 12,644 VM steps at 3 credits per Film and the set statement costs 19,734. At 200 credits the selections tie because the name-fact subqueries dominate, and the new count is about twice the existing `IN` count (12,995 versus 25,783). That statement is not in the tree.

## Populated Finds, core

`tests/watchlist-routes.mjs` offers `tmdb_91` off the Watchlist, with a discovery show inside the window and a current forecast. Both modes return that id. Legacy directors stay `actor/old` / `Legacy` and actors stay `actor/old2` / `Stored`. Canonical directors are holder `person:keep`, name `Анна`; actors are empty because that Film has no actor credit. Legacy: 102 statements, 30 returned rows, 0 credit statements. Canonical: 135 statements, 31 returned rows, 1 credit statement.

## 1,102-film list, nightly

`arrange({cohort:400, storedCast:true})` publishes the first snapshot. The first snapshot admits 400 of them. `Watchlist.settleAdmission` resolves those pending rows, and two further snapshots add 500 and 200. A final settlement leaves no pending admission. The sealed programme from `publishGeneration` already carries stored director and actor roles for all 1,100 cohort Films, so the later members are not bare ids. Each Film also has a canonical director and actor from four people. `film:tmdb:1001` has twelve further actor rows for the rank-index probe. One run, `IPTV_TEST_SUITE=non-functional`.

| mode | route | statements | invocations | returned rows | credit statements | other statements | cast checked |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| canonical | `/api/programme` | 1,560 | 593 | 21,321 | 1,102 | 431 | `c0` `person:d0`/`person:a0`; `c1001` `person:d1`/`person:a1` |
| canonical | `/api/watchlist` | 1,551 | 585 | 21,234 | 1,101 | 423 | the same two pairs |
| canonical | `/api/catalog/available` | 135 | 127 | 5,808 | 1 | 117 | `tmdb_91` `person:d0` and `person:a0` |
| legacy | `/api/programme` | 296 | 293 | 6,983 | 0 | 277 | `c0` and `c1001` stored director and actor |
| legacy | `/api/watchlist` | 289 | 286 | 6,907 | 0 | 270 | the same stored roles |
| legacy | `/api/catalog/available` | 102 | 94 | 5,780 | 0 | 95 | `tmdb_91` stored `actor/old` and `actor/old2` |

A statement is one SQL text. An invocation is one `batch` or one single query. 1,560 statements in 593 invocations means the stand-in already groups some of them. That grouping is not a count of Cloudflare D1 round trips. Returned rows are not billed scans. Each of the six sequential reads, and each of the six overlapping reads, returns the same ids, both cast samples on each list, the Finds offer, and 0 D1 rows written and 0 R2 writes.

The largest class on canonical programme is the credit statement, 1,102 of 1,560. Name facts sit inside that statement, so they are not a separate count. The next class is about 40 chunked identity reads (`film_external_id`, `film_redirect`, `tmdb_retirement_decision`, `film`). Revision and authority proofs are 25 on that route. Those are the non-credit work. They do not grow one-for-one with the cast. Credit statements are the same as the earlier run on the pre-merge tree. The other statement counts are lower because the merged readers issue fewer marker proofs.

Heap is a fresh Node process per mode. The process loads the bundle and that mode's fixture, then records `heapUsed` as the baseline. During the three routes together it samples at every D1 invocation, every R2 get, after each response body, and every 1ms. Canonical baseline 79,872,816 bytes, sampled maximum 112,255,352. Legacy baseline 79,872,752, sampled maximum 109,686,704. A second run of the same tree moves the sampled maximum with V8 collection. The earlier 194,645,952 figure pooled both modes and the parent that built the fixtures, and its batch sample could skip a run of single queries. These two figures replace it. They are still this process, not a Cloudflare isolate peak, and they are not a threshold.

`CREDIT_SELECTION_SQL` for `film:tmdb:1001` costs 4,540 VM steps on the current index and 4,109 after the staged rank index. The programme route stays at 1,560 statements and 21,321 returned rows. VM steps and returned rows are different quantities.

## Recommendation

Keep the per-film credit statement. The rejected set statement costs more VM steps on a small cast, so it is not a cheaper replacement. On this list the credit statement is the largest class: one per Film, 1,102 of 1,560. The rest is chunked identity and marker reads. This measurement does not say that 1,560 statements is an acceptable production bill, and it does not open Person readiness. The staged index trims one wide selection by about a tenth and does not remove the per-film statement.


