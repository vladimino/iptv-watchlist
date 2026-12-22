# AIR-816: deferred Films never reached the due window

**Date:** 2026-12-22. **Card:** [AIR-816](https://trello.com/c/xuJ72JqK). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), decision 5, amendment of 2026-12-22.
**Kind:** RCA from read-only production aggregates supplied with the task (D1 SELECT, 22 Dec 2026 about 14:40 UTC, not re-read here) and an offline fix on the real migration chain with synthetic Films. No production write, run, flag or migration.

## Observed

- 1,606 distinct never-deferred Films were due (since 16 to 20 Dec, mostly credits).
- About 800 Films had a first `core/tmdb` row due since 9 to 20 Dec with `retry_at` one minute after `due_since`. They have no `film_metadata` row, so no canonical poster on live surfaces.

## Cause

`dueFilms` read the partial index `catalog_enrichment_state_runnable (cohort, COALESCE(retry_at,''), due_since, ...)` from its head. An empty key sorts before every time, so all never-deferred rows came first. The merge by `due_since` ran only over the 50 Films already read. While at least 50 never-deferred Films were due, a deferred Film was never read, and new arrivals kept overtaking it. The anchor stream had the same shape. The occupancy-gap stream did not: its rows are terminal and no writer sets a retry time on them.

One minute is the first step of the deferral that follows a thrown error (`deferFilm`), so these Films threw once. What threw is not known from these reads.

## Change

The runnable and anchor streams are read as two ranges of the same index (no retry time; a retry time that has passed), each with its own window, page budget and cursor, and merged by `due_since`. Contract: [Priority and fairness](../../reference/domain/catalog-enrichment.md#priority-and-fairness).

Two query-plan facts shaped the SQL, both seen with `EXPLAIN QUERY PLAN`: keeping the constant retry column in the key of the first range makes SQLite sort the whole range, and a row value that starts with an indexed expression gives no lower bound, so the second range states its bound separately.

Cost: 10 page reads per pick instead of 6, at most one window of rows per page.

## Offline proof

`tests/catalog-enrichment-due-order.mjs` (core): 120 deferred core Films behind 1,200 never-deferred ones lead the pick (fails on `main` `f47cf2c`), the anchor stream, eligibility, page budget and cursors per range, page count and plans, and failing Films.

## Failing Films

`due_since` stays old after a deferral, so a Film that fails again returns to the head when its retry is due.

- **Transport failures** (12 old Films, source down): one request each, then every healthy Film in the same run.
- **One or two Films that throw on every attempt:** the healthy Films finish in the same run.
- **Three or more:** the run ends with `error_backoff` at the third error, before a healthy Film.

Model of repeated runs: K old Films that always throw, healthy younger Films, the hold tiers 1, 5, 15 and 60 minutes, and a wake at each quarter hour as the reconcile cron gives. Time until every healthy Film was done, observed for 8 hours:

| K | 30 healthy, `main` | 30 healthy, this change | 120 healthy, `main` | 120 healthy, this change |
| --- | --- | --- | --- | --- |
| 2 | 1 min | 1 min | 3 min | 3 min |
| 3 | 6 min | 6 min | 6 min | 9 min |
| 6 | 81 min | 81 min | 96 min | 83 min |
| 9 | 216 min | 216 min | 156 min | 218 min |
| 12 | 4 of 30 | 4 of 30 | 96 of 120 | 4 of 120 |
| 15 to 40 | none | none | 71 of 120 | none |

Without any wake during the hold, three such Films already stop all healthy work, because the hold and the retry use the same tiers; on `main` the same happens once fewer than 50 never-deferred Films are due. The hazard is therefore older than this change, but the change also exposes it while a large backlog exists. It is **not fixed here**: a remedy changes the run stop or the approved order, which the amendment does not cover.

## Not verified

- Production behaviour after deploy: that the deferred Films get their core, and how many throw again.
- What made them throw.
- D1's own plan for the two statements (checked on local SQLite only).
