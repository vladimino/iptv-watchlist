# AIR-993: Film-lane signal reads walked every pending Person signal and overloaded D1 (503)

Date: 2026-12-21 (UTC). Read-only observation (Workers Observability, D1 Analytics, one aggregate `SELECT`); no production write.

## Symptom

Finds, view, available, started and events answered 503 on almost every request. `GET /api/enrichment/footer/status` answered 200 with placeholders («нет данных») for nearly every source.

## Evidence

- The 503 body is `published_epg_unavailable` (`user_read_refused`, 54 events in 3 h). `readAuthority` in `src/published-epg.js` wraps a D1 overload into that code. At the same time the Catalog Enrichment orchestration logged `d1_overloaded`, and the footer logged `footer_source_degraded` (class `failed`) for freshness, index, catalog and queue.
- D1 Analytics for database `iptv`, 3 h window, top statements by rows read: the three `runnableSignals` selects (about 700, 560 and 560 calls) and the `mootPending`/`mootPresent` counts (about 490 calls) read about 205k rows per call, over 470M rows in total.
- `enrichment_signal` held 201,919 pending `person_admitted` rows (32,352 consumed, 918 pending `person_changed`, no pending Film signal). They were created by the Person scope activation at 12:27 UTC on 2026-12-21.
- The only index that serves `state='pending' ORDER BY armed_at` is `enrichment_signal_by_state (state, armed_at)`. `kind` is not in it, so every Film-lane read filtered the whole pending set one row at a time.

## Fix

The Film-lane reads address their own kinds through the primary key `(kind, subject, source, part)` (`INDEXED BY sqlite_autoindex_enrichment_signal_1`). The `others` select names the Film kinds (`anchor_changed`, `source_changed`, `protection_released`) instead of `NOT IN ('admitted','present')`, which also matched the Person kinds. Selection semantics and order are unchanged; no migration.

Local measurement (SQLite, 202k pending `person_admitted` rows, one `present` row): the old `others` plan 383 ms, the new plan 4 ms. `tests/catalog-enrichment-signal-scan.mjs` asserts the plan of every Film-lane statement on the real migrated schema.

## Not covered here

- `Worker exceeded memory limit` twice today on `/api/programme`; whole-catalog reads (15,068 rows) from `/api/programme` and the footer.
- A `published_epg_show` statement near 12M rows read per call.
- 503 on 19-20 December, before the Person activation, belong to the earlier D1 load family tracked in AIR-946.

- The Person lane read (`src/person-enrichment-store.js`, kind `person_admitted`/`person_changed`, `ORDER BY armed_at`) and the admin settings counts over `state='pending'` can walk the same backlog while it exists. They were not among the top statements in the 3 h window, so they are not changed here; if they appear in D1 Analytics after the deploy they get their own card.

## Acceptance still open

After deploy: no `enrichment_signal` statement of this size in D1 Analytics, no `published_epg_unavailable` or `d1_overloaded` over a window of at least one hour, and no 503 on the five routes. Until then the card stays open.

## Follow-up (2026-12-21, after the first deploy)

The signal-scan fix removed the ~205k-row statements, but `view` and `available` kept answering 503. The new `published_epg_refusal_cause` line (PR 1868) named the cause of every refusal: `d1_overloaded`, temporary, in the `catalog` stage of `available`. The heaviest remaining statement was the whole-catalog read `SELECT film_id, payload_json ... FROM discovery_admission WHERE state='current'` (about 15k rows per call, about 320 ms, about 19 a minute) issued by `GET /api/programme` and `GET /api/enrichment/footer/status`, which also fits a 28 s `programme`. Both callers passed a `project` function without the option that lets Discovery narrow the statement. `programme` now passes its own TMDB ids (`onlyTmdbIds`) and the footer its field list (`fields`), so the filtered or projected statement runs; the films returned are unchanged (`tests/catalog-read-programme-footer-narrow.mjs`). This is a hypothesis supported by the cause class and the statement load, not yet proven: acceptance stays open on production readback.

## Follow-up 2 (2026-12-22): the Finds page statement

After the narrowed catalog reads, `view` and `available` still answered 503 `d1_overloaded`. The refusals fall in the minutes in which D1 Analytics shows the Finds page statement (`WITH page AS ... FROM published_epg_show INDEXED BY published_epg_show_by_generation JOIN prediction_pointer ...`): one call read 11,329,501 rows and ran 2.65 s on a single-threaded D1, although the generation holds 17,236 discovery shows. Reproduced on a local database of the production sizes: with table statistics 2.3M VM steps; without them 41.2M. The planner, lacking statistics, joined `film_external_id tmdb -> published_epg_member m -> film_external_id lid` in the correlated check "a Letterboxd list member already carries this TMDB film" and, because the statement does not constrain `m.kind`, read every member of the generation per show (about 650 rows per show). The statement now fixes the order with `CROSS JOIN` (tmdb, lid, member) and names `m.kind IN ('programme','watchlist')`, the two values the schema allows, so the index `(programme_run_id, kind, film_id)` is searched by film. Result rows are byte-identical; 41.2M -> 2.8M VM steps without statistics, unchanged with them (`tests/published-epg-finds-member-plan.mjs`). That D1 production has no statistics for these tables is inferred from the 11.3M figure, not read. Acceptance stays open on production readback.

## Follow-up 3 (2026-12-22): the footer index and the programme cast

Read from production after #1887 (the footer logs a cause class), 13:41 to 14:00 UTC:

- **Footer.** Every footer request that was not itself refused lost `index` after 4 to 5 s with cause `sql`. After Stage A opened, `overlayFactView` pages 300 Film ids and bound one parameter per id; D1 allows 100. A read-only production check of the same `IN` list with 300 parameters is refused, and with one JSON parameter it answers in 0.4 ms (facts) and 17 ms (claims). Fixed: `json_each(?)`. An earlier hypothesis, a per-invocation query limit, is refuted: no source failed with `invocation_limit`.
- **503.** `GET /api/programme` ran 27.6 to 29.7 s per load, and the `d1_overloaded` refusals of `view`, `available`, `started`, `events` and of the other footer sources fall next to it. It read the canonical cast (one statement per Film) and the canonical titles of `catalogFilms` as well as of `films`. The size of `catalogFilms` in a response was not measured; for scale, the pinned generation has 7,374 distinct Films in `published_epg_show`, against 387 programme members (ADR 0267 carry-over rows of an earlier run can add to the list). That the credit statements are the main part of the 28 s is an inference: the credit statement was the top D1 statement of the window by time and count, but the duration also holds the titles, the posters, the catalog read and queueing. `public/` never reads `catalogFilms`. The canonical cast read became active with the `canonical` Person mode. Fixed: cast and canonical titles are read for `films` only.
- `sqlite_stat1` does not exist in the production database (read), which confirms the inference of follow-up 2.

Acceptance stays open on a production readback of the programme duration, the refusals and the footer.
