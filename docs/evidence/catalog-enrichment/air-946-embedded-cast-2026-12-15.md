# AIR-946 O3c — embedded cast read — 15 Dec 2026

Offline. The reader on `main` is unchanged. SQLite 3.45.1 here. VM steps and `process.memoryUsage().heapUsed` are not billed `rows_read` and not a Cloudflare isolate peak.

## Rejected set statement

Candidate `0a04f45e` (`EMBEDDED_CAST_SQL` in `src/film-person-authority.js` on that commit) replaced eight runs of `CREDIT_SELECTION_SQL` with one statement. Each Film kept a `LIMIT`, implemented as `rowid IN (SELECT rowid … ORDER BY source_ordinal, record_id, source LIMIT n)` and a second fetch. The count was rewritten from `film_id IN (SELECT value FROM json_each(?)) GROUP BY film_id` to `json_each LEFT JOIN`.

The comparison used those two SQL strings, a database with `film_person_credit_record`, the 0058 `(film_id, role, source_ordinal)` index, and `migrations/staged/film-person-credit-record-rank.sql`. Sixteen Films, eight asked, canonical mode, limit 201, `ANALYZE`, `.stats vmstep`. `person_alias` and `film_person_credit` were empty, so the legacy arm was present and limited to 0.

| credits per Film | eight `CREDIT_SELECTION_SQL` | one set statement | count, `IN` | count, `LEFT JOIN` |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 12,644 VM steps | 19,734 (1.56×) | 387 | 567 |
| 200 | 2,275,967 | 2,276,655 | 12,995 | 25,783 |

On a small cast the set statement does more work. On a large cast the name-fact subqueries inside the selection dominate and the two selections tie. The new count is slower. `EXPLAIN QUERY PLAN` of one rank probe on the current schema does not name `film_person_credit_record_by_rank`; after the staged index is created on the same file, the plan uses that index. The index is not applied.

## Populated Finds

`tests/watchlist-routes.mjs` offers `tmdb_91`, which is not a Watchlist member, with a discovery show inside the window and a current stored forecast. Both person modes return the id `tmdb_91`. Legacy directors stay `actor/old` / `Legacy` and actors stay `actor/old2` / `Stored`. Canonical directors are `keep` / `person:keep` / `Анна`, and actors are empty because that Film has no actor credit. Legacy uses 102 statements, 30 rows and 0 credit statements. Canonical uses 135 statements, 31 rows and 1 credit statement.

## 1,102-film list

The same file publishes 1,100 cohort members plus `w1` and `new1` in three snapshots of at most 400 new ids. One snapshot cannot add 1,100 ids: `publishSnapshot` refuses above `pendingCap` 500 (`admission_ledger_full`). The fixture marks the previous pending rows resolved between snapshots so the next scan can admit the next 400. That is the existing cap, not a larger writer.

Canonical mode. One process, `d1Standin` statement and result counts. Heap is `process.memoryUsage().heapUsed`, sampled every 20 ms during three concurrent reads of copied database files. A negative delta is garbage collection. The peak below is the process heap, not an isolate limit.

| route | status | films | statements | result rows | credit statements | name-fact statements |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `/api/programme` | 200 | 1,102 | 5,644 | 1,105 | 2 | 2 |
| `/api/watchlist` | 200 | 1,102 | 5,635 | 1,105 | 1 | 1 |
| `/api/catalog/available` | 200 | 0 | 5,588 | 1,130 | 0 | 0 |

Concurrent peak heap 117,703,192 bytes. Finds on this snapshot returned no film. The nonempty holder comparison is the separate case above.

The statement count on this list is about five per Film. Credit and name-fact statements stay at one or two, because the cohort lids have no canonical credit rows. The name-fact work that dominated the 200-credit VM-step comparison is inside `CREDIT_SELECTION_SQL` when a Film actually has credits. It is not the cost of this list.

## Recommendation

Keep the per-film `CREDIT_SELECTION_SQL`. The set statement costs more VM steps on a small cast and does not reduce the work that dominates a long cast. The 1,102-film routes are not waiting on cast batching. No weaker fence, cache, cap change or second rank migration.
