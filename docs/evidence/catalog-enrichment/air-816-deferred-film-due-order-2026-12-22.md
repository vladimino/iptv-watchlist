# AIR-816: why Films were deferred, and why they never came back

**Date:** 2026-12-22. **Card:** [AIR-816](https://trello.com/c/xuJ72JqK). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), decision 5, amendment of 2026-12-22.
**Kind:** RCA from read-only production aggregates (D1 SELECT, 22 Dec 2026, about 14:40 to 15:35 UTC), offline reproduction with the built Worker bundle, and two fixes. No production write, run, flag or migration.

Two defects met. Any upstream timeout or cooldown skip **threw** instead of being a transport outcome, which deferred the Film. The **due order** then never read a deferred Film again.

## Observed

- 1,606 distinct never-deferred Films were due (since 16 to 20 Dec, mostly credits).
- About 800 Films had a first `core/tmdb` row due since 9 to 20 Dec with `retry_at` one minute after `due_since`. They have no `film_metadata` row, so no canonical poster on live surfaces.

## Defect 1: a cooldown skip or a timeout threw a TypeError

`send` in `src/catalog-enrichment-sources.js` tests `error instanceof UpstreamCooldownSkip`. The module imports the class, and the module tests pass. In the Worker the import is replaced by `const {UpstreamCooldownSkip}=UpstreamCooldown;`, and the bundler (`scripts/bundle-scope.mjs`) handed over only exported functions and constants, not an `export class`. The name was `undefined`, so the test itself threw `TypeError: Right-hand side of 'instanceof' is not an object` for **every** error that reached it: a cooldown skip, a timeout, a network error. An HTTP 429 or 5xx is a response, not an error, so it was handled correctly.

The TypeError left `processFilm` after the state rows were created and before the core write. That is the stuck shape: due rows, `transport_streak` 1, no `failure_class`, no `film_metadata`. It is not caused by the Film's data.

Production evidence (ticks from 9 Dec):

- 598 ticks with 926 errors have the bare `lastError` "error" and no error code. The last one started at 03:41 UTC on 22 Dec.
- `cooldownSkips` is 0 in every daily total, although cooldowns were set. A skip was never recorded as a skip.
- A typical failing run: one Film with a Wikidata transport outcome (the response that sets the cooldown), then three errors. A Film with a TMDB anchor needs two requests (TMDB and Wikidata). Many runs with three errors sent only three requests, which fits TMDB asked and Wikidata skipped; others sent six, which fits a timeout.
- The two groups of the retry offset fit the two paths: 1 to 4 s after the start for a skip, 16 to 19 s for the 15 s timeout.
- The two Films with only `credits/letterboxd` due (`film:28dg`, `film:28nq`) failed in a run that sent no request at all, as a skip does.

**On current `main` the throw is hidden, not gone.** Commit `032f56c` (AIR-815, 22 Dec 03:54 UTC) catches any throw of a fetcher and records `network_error`. No bare error follows it. But a Letterboxd cooldown set at 09:31 UTC shows as `requests` 3, `transport` 3, `cooldownSkips` 0 in runs that sent 0 requests: the end of the cooldown is lost, so the Films are retried by the ordinary ladder (at once for a Watchlist first core) inside it.

Reproduced offline on real TMDB documents (not committed) of 18 Films: 13 that failed once in production, two that failed more often and three others:

| Code | Wikidata cooldown | Wikidata timeout | HTTP 429 |
| --- | --- | --- | --- |
| modules, any Film | core written | core written | core written |
| bundle before `032f56c` | throws, production row shape | throws, production row shape | core written |
| bundle before this change | core written, skip misread | core written, timeout misread | core written |
| bundle with this change | core written, waits for the cooldown | core written | core written |

Every cell holds for all 18 Films, so the failure does not depend on the document.

### Change

- The three scope builders hand over exported classes. `tests/worker-bundle-scope-names.mjs` (core) fails when a scope is asked for a name it does not have.
- Every throw around a Film is a `catalog_enrichment_film_failed` line and `lastError` names the error and the stage. Contract: [failure evidence](../../reference/domain/catalog-enrichment.md#contention-with-epg-publication).
- `tests/catalog-enrichment-film-throw.mjs` (core) runs the built bundle: skip, timeout and network error, a drain under a cooldown, the log line. It fails with the TypeError without the bundler change.

The same check found six other names that are `undefined` in the bundle, all older and outside this producer: `CanonicalPersonAdapters.CREDITS_PER_UNIT_MAX`, `CanonicalPersonReader.FILMOGRAPHY_MAX_LIMIT`, and `applyObservation`, `compareObservations`, `observe` and `validValue` of `PersonalFacts`. They are listed as known in the test and are not changed here.

## Defect 2: the due order

`dueFilms` read the partial index `catalog_enrichment_state_runnable (cohort, COALESCE(retry_at,''), due_since, ...)` from its head. An empty key sorts before every time, so all never-deferred rows came first. The merge by `due_since` ran only over the 50 Films already read. While at least 50 never-deferred Films were due, a deferred Film was never read, and new arrivals kept overtaking it. The anchor stream had the same shape. The occupancy-gap stream did not: its rows are terminal and no writer sets a retry time on them.

One minute is the first step of the deferral that follows a thrown error (`deferFilm`), so these Films threw once, by defect 1.

### Change

The runnable and anchor streams are read as two ranges of the same index (no retry time; a retry time that has passed), each with its own window, page budget and cursor, and merged by `due_since`. Contract: [Priority and fairness](../../reference/domain/catalog-enrichment.md#priority-and-fairness).

Two query-plan facts shaped the SQL, both seen with `EXPLAIN QUERY PLAN`: keeping the constant retry column in the key of the first range makes SQLite sort the whole range, and a row value that starts with an indexed expression gives no lower bound, so the second range states its bound separately.

Cost: 10 page reads per pick instead of 6, at most one window of rows per page.

### Offline proof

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
- That `cooldownSkips` becomes non-zero and `catalog_enrichment_film_failed` stays absent after deploy.
- Which upstream outcome hit each single Film: the ticks hold counts, not Film ids. The Letterboxd cooldown behind the 03:37 failures of the two Films below is not stored any more (the row keeps only its newest value).
- When the defect entered the bundle: the local history is shallow. The first counted throw is on 9 Dec.
- D1's own plan for the two statements (checked on local SQLite only).
