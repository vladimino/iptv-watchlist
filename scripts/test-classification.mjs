import path from 'node:path';

// AIR-490. Every tests/*.mjs file is named here exactly once. tests/test-classification.mjs fails when a file is missing, duplicated or new.
// core: result, contract, integrity, CAS/fence/replay, boundedness, call or SQL counts, timeouts as semantics, and resource hard caps a safe deploy needs.
// non-functional: runner wall-clock, latency, p95, throughput, CPU or heap profiles, benchmarks, and mutation testing (how well the tests kill mutants).
// split: one file holds both. nonFunctional(id, fn) in tests/suite-gate.mjs runs fn only in the non-functional suite.
// support: imported library, not a test. fixture: historical file the public suite does not run.
// timeoutMs + timeoutNote: optional per-file nightly limit with its measured rationale (scripts/run-tests.mjs; never a global increase).
// parked: optional field of a non-functional entry; the owner parked the file, no suite runs it. It stays classified (tests/test-classification.mjs checks the reason and the return condition).
// A name containing budget, memory or mutation is not itself the classification.
export const CORE_REASON='Result, contract, integrity, CAS/fence/replay, boundedness, call or SQL counts, timeout semantics, or a resource hard cap a safe deploy needs. No runner wall-clock, percentile latency, throughput, heap profile, or mutant-kill check.';
export const FILES={
 "public-page-chrome.mjs": {
  "suite": "core",
  "note": "AIR-1261: every public page has the events feed under its filters and the status footer; served assets and page code, GET only."
 },
 "collections-page.mjs": {
  "suite": "core",
  "note": "AIR-1261: the «Списки» overview page rules, served assets and navigation entry."
 },
 "admin-collections.mjs": {
  "suite": "core",
  "note": "AIR-1264: the Admin section «Списки»: its owner reads write nothing and its page commands against the built Worker."
 },
 "admin-film-titles.mjs": {
  "suite": "core",
  "note": "AIR-1250: the owner read of TMDB titles of one Film; refusals ask TMDB nothing."
 },
 "discovery-resolver-replay.mjs": {
  "suite": "core",
  "note": "AIR-1277: the offline resolver replay over a synthetic pinned dataset; false positives, regressions and coverage gaps hold a rule."
 },
 "airing-rarity-read-api.mjs": {
  "suite": "core",
  "note": "AIR-1272: the rarity reader, the Finds filter before LIMIT, query plans, and unchanged route answers until the projection is ready."
 },
 "country-filter.mjs": {
  "suite": "core"
 },
 "film-card-countries.mjs": {
  "suite": "core",
  "note": "Countries on Film cards: one bulk read, the card line, missing schema."
 },
 "limb-owner-priority.mjs": {
  "suite": "core",
  "note": "ADR 0317: owner answers take the lease from a running chunk; races, abandoned request, pause."
 },
 "discovery-owner-yield.mjs": {
  "suite": "core",
  "note": "ADR 0317: a paged chunk gives way once per request and spends no chunk of the series."
 },
 "air-946-schema-facts.mjs": {
  "suite": "core"
 },
 "display-counts-queue.mjs": {
  "suite": "core"
 },
 "filter-memory.mjs": {
  "suite": "core"
 },
 "display-counts.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-credit-removal-read-cost.mjs": {
  "suite": "core",
  "note": "AIR-1287 read cost: the stale-credit read equals its first form and reads rows by the Film's credits and list, not by the claim table, on local D1."
 },
 "cast-facts-statement.mjs": {
  "suite": "core",
  "note": "AIR-764 read cost: the set-based cast name facts equal the shared subqueries and read about half the rows on local D1."
 },
 "airing-rarity-maintenance.mjs": {
  "suite": "core",
  "note": "AIR-1270 / ADR 0322. Airing Rarity shared rules, the hourly maintenance step and the history repair protocol over the real chain plus the staged carrier: day rules, holds, corrections, merges, restart, races, inertness, D1 rows read and written on the workerd engine."
 },
 "airing-rarity-fill.mjs": {
  "suite": "core",
  "note": "AIR-1271 / ADR 0322. The operator fill over the real chain plus the staged carrier and the production D1 transport: dry run writes nothing, interrupted and lost writes resume, generation advance, merge, late repair, coverage boundary, verification before completion, close; the pass statement cap."
 },
 "airing-rarity-notifications.mjs": {
  "suite": "core",
  "note": "AIR-1275 / ADR 0322 section 7. The rare and rare_find notification reasons through the reconciling step, maintenance step, activation and feed readers: first known and returned, gap, one episode, find once ever, late prediction, settings, silent activation, unavailable rarity, unchanged behaviour without the tables."
 },
 "staged-film-airing-rarity.mjs": {
  "suite": "core",
  "note": "AIR-1269 / ADR 0322. Staged Airing Rarity carrier over the real chain: DDL only, constraints, no existing object changed, keyed and indexed plans."
 },
 "migration-0122-airing-rarity.mjs": {
  "suite": "core",
  "note": "AIR-1269 / ADR 0322. Numbered 0122 Airing Rarity tables: carrier bytes, refusals, rollback, existing objects unchanged, writer and reader on the applied schema, D1 engine."
 },
 "person-gender.mjs": {
  "suite": "core",
  "note": "AIR-1291. Person source gender: parsing, TMDB over Wikidata, inert before 0123, stored by the existing lookups and rechecks, the «Актриса» labels."
 },
 "migration-0124-retire-v1-prediction-tables.mjs": {
  "suite": "core",
  "note": "AIR-893 / ADR 0245 decisions 10 and 12. Numbered 0124: refusals, populated predecessor over the real chain, only three tables and their triggers dropped, D1 engine."
 },
 "airing-context.mjs": {
  "suite": "core",
  "note": "AIR-1318 / ADR 0333 decisions 16 and 18. XMLTV context of title-matched showings: bounded, inert before 0125, changed rows only, expiry, a failed write never fails the publication."
 },
 "airing-correction.mjs": {
  "suite": "core",
  "note": "AIR-1318 / ADR 0333 decisions 1-15, detach and undo through the built Worker: append-only evidence, immediate fix of the airing and history, publication and catch-up, completed read, Discovery's occupied airing, cache keys."
 },
 "airing-correction-page.mjs": {
  "suite": "core",
  "note": "AIR-1318 / ADR 0333. «Программа» after a lost, refused or superseded press: no dead «Отменить»."
 },
 "airing-addition.mjs": {
  "suite": "core",
  "note": "AIR-1318 / ADR 0333 decision 9, choosing a TMDB movie or an unadmitted catalogue Film through the built Worker: admission without an observation, the intent across a failure before the press record, refusals, idempotence, supersession, and the undo that removes the added Film."
 },
 "airing-choice.mjs": {
  "suite": "core",
  "note": "AIR-1318 / ADR 0333 decisions 7-15, choosing a Film of the catalogue through the built Worker: the picker's exclusions, the owner row and its key, readers and Finds, publication from the scan's slot, catch-up, history and undo."
 },
 "migration-0125-airing-correction.mjs": {
  "suite": "core",
  "note": "AIR-1318 / ADR 0333. Numbered 0125: refusals, existing objects unchanged, append-only press record, bounded context, D1 engine."
 },
 "migration-0123-person-gender.mjs": {
  "suite": "core",
  "note": "AIR-1291. Numbered 0123 person_gender_source: refusals, existing objects unchanged, D1 engine."
 },
 "migration-0119-collections.mjs": {
  "suite": "core",
  "note": "ADR 0321. Numbered 0119 Collections schema: refusals, keys, foreign keys, merge and delete paths, indexed reads."
 },
 "migration-0121-retire-v1-show-tables.mjs": {
  "suite": "core",
  "note": "AIR-860 / ADR 0248 decision 14. Numbered 0121: refusals, populated predecessor over the real chain, only the five objects dropped, D1 engine."
 },
 "collections-api.mjs": {
  "suite": "core",
  "note": "AIR-1260, ADR 0321. /api/collections and /mcp/site collection_* through the built Worker: authorization, outcomes, admission and refusals, retries, counters, provenance, no write on read, D1 bounds; a run of several steps, its query budget, expiry, temporary failures and overlap (AIR-1256)."
  },
 "film-russian-recheck.mjs": {
  "suite": "core",
  "note": "AIR-1292. Recheck of a missing Russian title or synopsis: schedule on settle and on the catch-up page, lowest lane, owner lock, Russian values kept, data that appears later arrives."
 },
 "catalog-enrichment-tv.mjs": {
  "suite": "core",
  "note": "AIR-1299, ADR 0328. A TMDB TV Film in enrichment: typed tv:<id> anchor, movie/TV number safety, TV payload and localization, agreement, credits from Letterboxd, failure states, idempotency, the settled backlog."
  },
 "film-source-refresh.mjs": {
  "suite": "core",
  "note": "AIR-1322, ADR 0338. Flag modes, changes feed cursor and failures, safety pass, comparison with unchanged movie, TV and corrected Films, refresh reopening as earned core, daily cap, observe writes nothing but its cursor."
 },
 "film-release.mjs": {
  "suite": "core",
  "note": "AIR-1267. Release facts: typed date and status, recheck schedule, writer, recheck lane, catch-up seed, TV Film, outage, read contract, schema absent."
 },
 "collections-home-film.mjs": {
  "suite": "core",
  "note": "AIR-1263. /api/collections/selection and /film, the Finds collection filter cut before the LIMIT by film.id, refusal, saved scenario key; no write on read."
 },
 "collections-ui.mjs": {
  "suite": "core",
  "note": "AIR-1263. Film page lists popup and section (autosave, «Сохранено» after success only, restore and retry, global exclusion) and the main page filter selection."
 },
 "collections-batch.mjs": {
  "suite": "core",
  "note": "AIR-1324. The collection_members batch action: refusals, duplicates and redirects, exclusions, replay and expiry, concurrent change, one Event, 1000 Films within the D1 and MCP bounds."
 },
 "collections-events.mjs": {
  "suite": "core",
  "note": "AIR-1265, ADR 0321 decision 8. Collection Events and the milestone evaluator on the real schema: silent fill, 50/75 once, completion and reopening by cause, import as one change, CAS, tick, no write on read."
 },
 "collection-page.mjs": {
  "suite": "core",
  "note": "AIR-1262. The collection page: its filters over the real schema, unread facts refused, shared scenarios, the page module and its document."
 },
 "collections.mjs": {
  "suite": "core",
  "note": "AIR-1259, ADR 0321. Collections writer and read model: idempotency, exclusions and restore, imports, merge, progress and filters, query plans, no write on read."
 },
 "migration-0120-film-release.mjs": {
  "suite": "core",
  "note": "AIR-1266. Numbered 0120 release facts: refusals, state rebuild keeps rows and objects, same work and plans on 119 and 120, D1 engine."
 },
 "migration-0118-person-alias-original-index.mjs": {
  "suite": "core",
  "note": "Numbered 0118 original-name index: refusals, one index, same names, planner and rows read on local D1."
 },
 "migration-0115-display-count-summary.mjs": {
  "suite": "core",
  "note": "ADR 0315. Numbered 0115 display count summary: refusals, one empty table, two groups, no downgrade."
 },
 "watchlist-cache-alias-copy.mjs": {
  "suite": "core",
  "note": "One-time reviewed copy of cache-only search titles into film_alias: dry run, confirm digest, idempotent."
 },
 "film-tmdb-detail.mjs": {
  "suite": "core",
  "note": "ADR 0244 amendment. Numbered 0116: countries and characters, inert before apply, background fill."
 },
 "prediction-research-store.mjs": {
  "suite": "core",
  "note": "ADR 0318. Numbered 0117: facts, spend and series membership, inert before apply."
 },
 "person-footer-counts.mjs": {
  "suite": "core"
 },
 "admin-dashboard.mjs": {
  "suite": "core"
 },
 "film-tmdb-replace.mjs": {
  "suite": "core"
 },
 "film-removal-owner.mjs": {
  "suite": "core"
 },
 "film-removal-policy.mjs": {
  "suite": "core"
 },
 "film-removal-readers.mjs": {
  "suite": "core"
 },
 "film-letterboxd-check.mjs": {
  "suite": "core"
 },
 "actual-rating-filter.mjs": {
  "suite": "core"
 },
 "anticipated-finds-route.mjs": {
  "suite": "core"
 },
 "airing-rarity-ui.mjs": {
  "suite": "core"
 },
 "airing-rarity-surfaces.mjs": {
  "suite": "core"
 },
 "anticipated-filter.mjs": {
  "suite": "core"
 },
 "activity-ui.mjs": {
  "suite": "core"
 },
 "activity.mjs": {
  "suite": "core"
 },
 "letterboxd-archive-import.mjs": {
  "suite": "core"
 }, "letterboxd-archive-job.mjs": {
  "suite": "core"
 },
 "letterboxd-archive-import-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1076: one-rule mutants of the archive import engine in the built bundle; each is killed by letterboxd-archive-import."
 },
 "admin-actions-presentation.mjs": {
  "suite": "core"
 },
 "admin-actions-view.mjs": {
  "suite": "core"
 },
 "admin-actions.mjs": {
  "suite": "core"
 },
 "admin-film-title-api.mjs": {
  "suite": "core"
 },
 "admin-film-title-page.mjs": {
  "suite": "core"
 },
 "admin-health-api.mjs": {
  "suite": "core"
 },
 "admin-identity-work-api.mjs": {
  "suite": "core"
 },
 "admin-letterboxd-page.mjs": {
  "suite": "core"
 },
 "letterboxd-archive-old-flow-gone.mjs": {
  "suite": "core"
 },
 "admin-limb-garden.mjs": {
  "suite": "core"
 },
 "limb-add-film.mjs": {
  "suite": "core"
 },
 "limb-epg-pause.mjs": {
  "suite": "core"
 },
 "limb-wrong-match.mjs": {
  "suite": "core"
 },
 "limb-wrong-match-ui.mjs": {
  "suite": "core"
 },
 "admin-limb-startup.mjs": {
  "suite": "core"
 },
 "admin-limbo-api.mjs": {
  "suite": "core"
 },
 "admin-live-all-catalogue-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1026: one-rule mutants of the all-catalogue Admin reads in the built bundle; each is killed by admin-live-all-catalogue."
 },
 "admin-live-all-catalogue.mjs": {
  "suite": "core"
 },
 "admin-live-film-queues-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1024: one-rule mutants of the live Film queue routes in the built bundle; each is killed by admin-live-film-queues."
 },
 "admin-live-film-queues.mjs": {
  "suite": "core"
 },
 "admin-live-health-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1028: one-rule mutants of live programme Health in the built bundle; each is killed by admin-live-health."
 },
 "admin-live-health.mjs": {
  "suite": "core"
 },
 "admin-live-limbo-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1030: one-rule mutants of live Limb and identity work in the built bundle; each is killed by admin-live-limbo."
 },
 "admin-live-limbo.mjs": {
  "suite": "core"
 },
 "admin-live-person-queues-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1025: one-rule mutants of the live Person queue reads in the built bundle; each is killed by admin-live-person-queues."
 },
 "admin-live-person-queues.mjs": {
  "suite": "core"
 },
 "admin-live-reader-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1023: one-rule mutants of the unbundled Admin live reader; each is killed by admin-live-reader."
 },
 "admin-live-reader.mjs": {
  "suite": "core"
 },
 "admin-live-review-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-1027: one-rule mutants of the title review point read; each is killed by admin-live-review."
 },
 "admin-live-review.mjs": {
  "suite": "core"
 },
 "admin-channels-api.mjs": {
  "suite": "core"
 },
 "admin-channels-domain.mjs": {
  "suite": "core"
 },
 "admin-channels-page.mjs": {
  "suite": "core"
 },
 "background-pause.mjs": {
  "suite": "core"
 },
 "background-run.mjs": {
  "suite": "core"
 },
 "admin-settings-page.mjs": {
  "suite": "core"
 },
 "admin-posters-api.mjs": {
  "suite": "core"
 },
 "admin-film-prediction.mjs": {
  "suite": "core"
 },
 "admin-programme-read-guard.mjs": {
  "suite": "core"
 },
 "admin-query.mjs": {
  "suite": "core"
 },
 "admin-shell.mjs": {
  "suite": "core"
 },
 "admin-stored-key-links.mjs": {
  "suite": "core"
 },
 "adr-0142-examples.mjs": {
  "suite": "core",
  "note": "Auditable index of ADR 0142 examples onto covering tests; not a coverage certificate by itself."
 },
 "air-100-rollout.mjs": {
  "suite": "core"
 },
 "air-376-small-fixes.mjs": {
  "suite": "core"
 },
 "air-566-residual-nonfilm-audit.mjs": {
  "suite": "core"
 },
 "air-566-serial-rule-replay.mjs": {
  "suite": "core"
 },
 "air-579-index-candidates-offline.mjs": {
  "suite": "core"
 },
 "air-86-replay.mjs": {
  "suite": "core"
 },
 "air-94-screening-audit.mjs": {
  "suite": "core"
 },
 "air-97-rescore.mjs": {
  "suite": "core"
 },
 "air-99-census.mjs": {
  "suite": "core"
 },
 "air-99-detail.mjs": {
  "suite": "core"
 },
 "alias-provenance.mjs": {
  "suite": "core"
 },
 "anticipated-ui.mjs": {
  "suite": "core"
 },
 "build-atomic-dist.mjs": {
  "suite": "core"
 },
 "candidate-discovery.mjs": {
  "suite": "core"
 },
 "canonical-catalog-reader-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-catalog-reader.mjs": {
  "suite": "core"
 },
 "canonical-catalog-titles-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-catalog-titles.mjs": {
  "suite": "core"
 },
 "catalog-search-ui.mjs": {
  "suite": "core"
 },
 "catalog-search-consumer-contract.mjs": {
  "suite": "core"
 },
 "catalog-surface-titles.mjs": {
  "suite": "core"
 },
 "canonical-catalog-metadata.mjs": {
  "suite": "core"
 },
 "canonical-admin-dictionaries.mjs": {
  "suite": "core"
 },
 "canonical-footer-export.mjs": {
  "suite": "core"
 },
 "canonical-dictionary-producer-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-dictionary-producer.mjs": {
  "suite": "core"
 },
 "canonical-test-database.mjs": {
  "suite": "core"
 },
 "canonical-discovery-admission-producer-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-discovery-admission-producer.mjs": {
  "suite": "core"
 },
 "discovery-answer-packet-bulk.mjs": {
  "suite": "core"
 },
 "discovery-answer-packet.mjs": {
  "suite": "core"
 },
 "discovery-lease-fences.mjs": {
  "suite": "core"
 },
 "discovery-title-source.mjs": {
  "suite": "core"
 },
 "discovery-title-source-events.mjs": {
  "suite": "core"
 },
 "discovery-title-source-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-epg-person-producer-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-epg-person-producer.mjs": {
  "suite": "core"
 },
 "canonical-epg-producer-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-epg-producer.mjs": {
  "suite": "core"
 },
 "canonical-exception-decisions.mjs": {
  "suite": "core"
 },
 "canonical-film-external-ids-producer-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-film-external-ids-producer.mjs": {
  "suite": "core"
 },
 "catalog-available-scoped.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-availability.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-fixtures.mjs": {
  "suite": "support",
  "note": "AIR-605 library: injected Letterboxd, TMDB and Wikidata responses for the Catalog Enrichment producer. Executing this file runs no check; catalog-enrichment-producer.mjs and migration-window-v47-runtime-compat.mjs import it."
 },
 "d1-migration-window-production.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v56.mjs": {
  "suite": "core"
 },
 "discovery-catalog-read-log.mjs": {
  "suite": "core"
 },
 "epg-publication-busy.mjs": {
  "suite": "core"
 },
 "finds-carry-over-replay.mjs": {
  "suite": "core"
 },
 "finds-carry-over.mjs": {
  "suite": "core"
 },
 "finds-candidates.mjs": {
  "suite": "core"
 },
 "programme-read-memory.mjs": {
  "suite": "core"
 },
 "letterboxd-admission-callers.mjs": {
  "suite": "core"
 },
 "letterboxd-admission-closed.mjs": {
  "suite": "core"
 },
 "letterboxd-admission-documents.mjs": {
  "suite": "core"
 },
 "letterboxd-admission-d1.mjs": {
  "suite": "core"
 },
 "letterboxd-admission-authority.mjs": {
  "suite": "core"
 },
 "film-lid-admission-merge.mjs": {
  "suite": "core"
 },
 "film-lid-admission-migration.mjs": {
  "suite": "core"
 },
 "letterboxd-lid-only-proof.mjs": {
  "suite": "core"
 },
 "letterboxd-reverse-retirement.mjs": {
  "suite": "core"
 },
 "letterboxd-rated-archive-unified.mjs": {
  "suite": "core"
 },
 "letterboxd-real-markup-h1.mjs": {
  "suite": "core"
 },
 "letterboxd-lid-only-admission-d1.mjs": {
  "suite": "core"
 },
 "admin-lid-recheck-route.mjs": {
  "suite": "core"
 },
 "lid-attach-helpers.mjs": {
  "suite": "core"
 },
 "lid-attach-migrations.mjs": {
  "suite": "core"
 },
 "lid-tmdb-attach-d1.mjs": {
  "suite": "core"
 },
 "letterboxd-check-legacy-report.mjs": {
  "suite": "core"
 },
 "letterboxd-owner-race-d1.mjs": {
  "suite": "core"
 },
 "letterboxd-owner-action-atomic.mjs": {
  "suite": "core"
 },
 "ci-telemetry.mjs": {
  "suite": "core"
 },
 "test-impact.mjs": {
  "suite": "core",
  "note": "AIR-1309: the affected-test selector on small source trees, its command line in a shallow repository, and one check on this repository."
 },
 "ci-shards.mjs": {
  "suite": "core"
 },
 "refit-core-weights.mjs": {
  "suite": "core"
 },
 "claim-ledger-veto.mjs": {
  "suite": "core"
 },
 "migration-window-v47-runtime-compat.mjs": {
  "suite": "core"
 },
 "film-people-block.mjs": {
  "suite": "core"
 },
 "person-catalog-api.mjs": {
  "suite": "core",
  "note": "AIR-997: person-catalog/1 list on the real migration chain and the staged Person index; every filter and order against a plain computation, cursors, partial failures, zero writes, plans."
 },
 "person-catalog-screen.mjs": {
  "suite": "core"
 },
 "person-bell-ui.mjs": {
  "suite": "core"
 },
 "person-catalog-shapes.mjs": {
  "suite": "core"
 },
 "guide-activity.mjs": {
  "suite": "core"
 },
 "guide-page-favourites.mjs": {
  "suite": "core"
 },
 "guide-page-model.mjs": {
  "suite": "core"
 },
 "guide-page-refresh.mjs": {
  "suite": "core"
 },
 "page-titles.mjs": {
  "suite": "core"
 },
 "person-catalog-shell.mjs": {
  "suite": "core"
 },
 "person-page.mjs": {
  "suite": "core"
 },
 "person-source-names.mjs": {
  "suite": "core"
 },
 "canonical-film-writers-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-film-writers.mjs": {
  "suite": "core"
 },
 "film-facts-writer-retirement.mjs": {
  "suite": "core"
 },
 "alias-identity-reader-retirement.mjs": {
  "suite": "core"
 },
 "retired-tv-claim-readers.mjs": {
  "suite": "core"
 },
 "ratings-link-lid-claim-retirement.mjs": {
  "suite": "core"
 },
 "canonical-handoff-readiness.mjs": {
  "suite": "core"
 },
 "canonical-metadata-sync-producer.mjs": {
  "suite": "core"
 },
 "canonical-rated-admission-bundle.mjs": {
  "suite": "core"
 },
 "canonical-rated-admission-producer.mjs": {
  "suite": "core"
 },
 "canonical-person-mutation-producer-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-person-mutation-producer.mjs": {
  "suite": "core"
 },
 "canonical-person-membership.mjs": {
  "suite": "core"
 },
 "canonical-person-film-revision.mjs": {
  "suite": "core"
 },
 "canonical-person-writer-inventory.mjs": {
  "suite": "core"
 },
 "canonical-person-reconciliation.mjs": {
  "suite": "core"
 },
 "canonical-person-writers-shadow.mjs": {
  "suite": "core"
 },
 "canonical-person-name-link.mjs": {
  "suite": "core"
 },
 "canonical-person-name-link-english.mjs": {
  "suite": "core"
 },
 "canonical-person-name-link-producer.mjs": {
  "suite": "core"
 },
 "person-credit-names-rearm.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-person-concurrency.mjs": {
  "suite": "core",
  "note": "AIR-1194: concurrent Person units of one credits chunk: same stored result, role siblings never in flight together, one failing unit, paced run sequential."
 },
 "original-title-g2-rearm.mjs": {
  "suite": "core"
 },
 "canonical-person-name-link-tv.mjs": {
  "suite": "core"
 },
 "canonical-person-admin-identity.mjs": {
  "suite": "core"
 },
 "canonical-person-credit-reader-mode.mjs": {
  "suite": "core"
 },
 "air764-cast-flip-race.mjs": {
  "suite": "core"
 },
 "air764-cast-credit-selection.mjs": {
  "suite": "core"
 },
 "canonical-person-reader.mjs": {
  "suite": "core"
 },
 "canonical-person-parity.mjs": {
  "suite": "core"
 },
 "canonical-person-state-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-person-state.mjs": {
  "suite": "core"
 },
 "canonical-person.mjs": {
  "suite": "core"
 },
 "canonical-producer-admission-handoff.mjs": {
  "suite": "core"
 },
 "canonical-producer-owed-integration.mjs": {
  "suite": "core"
 },
 "canonical-producer-adapters-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-adapters.mjs": {
  "suite": "core"
 },
 "canonical-producer-budget-boundaries.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-948 CI-3. Limit 2100 keeps every boundary kind (sweep end, successor past the last unit, completion end) and the reopen path stays in core. Limit 2300 repeats those three shapes and is nightly."
 },
 "canonical-producer-budget-lib.mjs": {
  "suite": "support",
  "note": "AIR-572 library: the Producer budget fixture and the chain driver. Executing this file runs no check; canonical-producer-budget.mjs and canonical-producer-budget-boundaries.mjs import it."
 },
 "canonical-producer-attempt-deadline.mjs": {
  "suite": "core"
 },
 "canonical-producer-epoch-budget.mjs": {
  "suite": "core"
 },
 "canonical-producer-stop-readback.mjs": {
  "suite": "core"
 },
 "canonical-producer-ensure-successor.mjs": {
  "suite": "core"
 },
 "canonical-producer-lease-boundary.mjs": {
  "suite": "core"
 },
 "canonical-producer-first-cause.mjs": {
  "suite": "core"
 },
 "canonical-producer-ledger.mjs": {
  "suite": "core"
 },
 "canonical-producer-telemetry.mjs": {
  "suite": "core"
 },
 "canonical-producer-admission.mjs": {
  "suite": "core"
 },
 "canonical-producer-fast-path.mjs": {
  "suite": "core"
 },
 "canonical-producer-plan-discontinuity.mjs": {
  "suite": "core"
 },
 "canonical-producer-handoff-scenarios.mjs": {
  "suite": "core"
 },
 "canonical-producer-combined-tick.mjs": {
  "suite": "core"
 },
 "canonical-producer-stage3-matrix.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "The streak ladder, Retry-After, one ordinary completion and one credited hand-off of a seeded streak stay in core. The 70-epoch walk and the narrow-limit credit-reset hand-off are nightly."
 },
 "canonical-producer-attempt-prevention.mjs": {
  "suite": "core"
 },
 "canonical-producer-budget.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-948 CI-3. The representative chain, the production-limit lost-receipt recovery, the infeasible no-write and the fresh and same-memory replay stay in core. The same lost-receipt recovery at the test limit 3200 is nightly."
 },
 "canonical-producer-chain.mjs": {
  "suite": "core"
 },
 "canonical-producer-identity-isolation.mjs": {
  "suite": "core"
 },
 "canonical-producer-required-children.mjs": {
  "suite": "core"
 },
 "canonical-producer-driver-mutation-b.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-driver-mutation-c.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-driver-mutation-lib.mjs": {
  "suite": "support",
  "note": "Library of runMutationPart. Executing this file runs no check. The three driver part files import it and run the mutant-kill checks in the non-functional suite."
 },
 "canonical-producer-driver-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-driver.mjs": {
  "suite": "core"
 },
 "canonical-producer-events.mjs": {
  "suite": "core"
 },
 "canonical-producer-outcome-d1-events.mjs": {
  "suite": "core"
 },
 "canonical-producer-movie-ref.mjs": {
  "suite": "core"
 },
 "canonical-producer-run-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-run.mjs": {
  "suite": "core"
 },
 "canonical-producer-schema-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-schema.mjs": {
  "suite": "core"
 },
 "canonical-producer-store-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-producer-store.mjs": {
  "suite": "core"
 },
 "canonical-producers.mjs": {
  "suite": "core"
 },
 "canonical-read-model.mjs": {
  "suite": "core"
 },
 "film-aggregate.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Ancestry work at 128 children and a short chain stays in core. Stars of 1,000 and 20,000, 1,500 grandchildren and a 3,000-long chain are nightly."
 },
 "migration-0043-film-redirect-index.mjs": {
  "suite": "core"
 },
 "migration-head.mjs": {
  "suite": "core",
  "note": "Helper, not a test: the head version of the migration manifest, so full-chain fixtures do not pin a literal version."
 },
 "migration-0055-ratings-view-fact-key-index.mjs": {
  "suite": "core"
 },
 "migration-0057-event-publication.mjs": {
  "suite": "core"
 },
 "migration-0087-event-publication-split-retirement.mjs": {
  "suite": "core",
  "note": "AIR-800. Offline scratch proof of numbered 0087 (assigned, not applied): pin equality, empty-family DROP of the 0057 split, refusals before any object is dropped, and publicationSchemaVerdict absent after a complete DROP."
 },
 "migration-0060-repair-outcome.mjs": {
  "suite": "core"
 },
 "migration-0061-catalog-enrichment-episode.mjs": {
  "suite": "core"
 },
 "person-enrichment-ai.mjs": {
  "suite": "core"
 },
 "person-enrichment-sources.mjs": {
  "suite": "core"
 },
 "person-enrichment-store.mjs": {
  "suite": "core"
 },
 "person-enrichment-status.mjs": {
  "suite": "core"
 },
 "footer-person-enrichment.mjs": {
  "suite": "core"
 },
 "person-enrichment-monitor.mjs": {
  "suite": "core"
 },
 "person-enrichment-parity.mjs": {
  "suite": "core"
 },
 "person-enrichment-producer.mjs": {
  "suite": "core"
 },
 "person-enrichment-executor.mjs": {
  "suite": "core"
 },
 "person-enrichment-lane.mjs": {
  "suite": "core"
 },
 "person-enrichment-counters.mjs": {
  "suite": "core"
 },
 "person-enrichment-writer.mjs": {
  "suite": "core"
 },
 "person-enrichment-plan.mjs": {
  "suite": "core"
 },
 "person-portrait.mjs": {
  "suite": "core"
 },
 "person-portrait-source-candidate.mjs": {
  "suite": "core"
 },
 "migration-0065-person-enrichment.mjs": {
  "suite": "core"
 },
 "migration-0058-canonical-person.mjs": {
  "suite": "core"
 },
 "canonical-person-0058-production.mjs": {
  "suite": "core"
 },
 "canonical-person-o2-production.mjs": {
  "suite": "core"
 },
 "canonical-person-v1-parity.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. The original nine-person world stays on migrated() and the process-local schema cache."
 },
 "canonical-person-v1-reconcile.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. The stops and completeness cases are the contract, not a repeated cohort."
 },
 "canonical-person-v1-proof.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. The film proof and movement re-judgement stay in core."
 },
 "canonical-person-v1-diagnostics.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. The original diagnostics contract stays in core."
 },
 "canonical-person-v1-retention.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. PASS-only retention, seals and pin mismatches stay in core."
 },
 "canonical-person-o3-production.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. One reconciled world and the retained PASS artifact with private copies already exist; the 16 s is real O2/V1/O3, CAS and stale-artifact work, not repeated setup."
 },
 "migration-0059-event-record.mjs": {
  "suite": "core"
 },
 "migration-0061-refusal-ledger.mjs": {
  "suite": "core"
 },
 "event-record-publisher.mjs": {
  "suite": "core"
 },
 "event-generation-staging.mjs": {
  "suite": "core"
 },
 "event-d1-statement-limits.mjs": {
  "suite": "core"
 },
 "events-0074-package.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v73.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v74.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v75.mjs": {
  "suite": "core"
 },
 "schema-template-contract.mjs": {
  "suite": "core"
 },
 "typed-refs-fixture.mjs": {
  "suite": "support",
  "note": "AIR-861 library: typed source reference columns on partial scratch chains and stand-in binders. Executing this file runs no check."
 },
 "schema-template.mjs": {
  "suite": "support",
  "note": "AIR-987 library: run-level schema template (real migration chain replayed once per upTo, copied per test). Executing this file runs no check; tests/schema-template-contract.mjs does."
 },
 "watchlist-discovery-receipts-0076.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-repair-index-0077.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v76.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v77.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v78.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v79.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v80.mjs": {
  "suite": "core",
  "note": "AIR-946 O4c. The shared operator window v80 to v81 for published_epg_stage_live_claim, numbered and not applied: pins, status, one apply with the pre-batch image, a refused digest, a statement failure, a stage-count change, a plan mismatch that is committed and not accepted, a lost response that still landed, and an unreadable landing."
 },
 "d1-migration-window-v81.mjs": {
  "suite": "core",
  "note": "AIR-720 E1.2. The shared operator window v81 to v82 for the Events write-admission carrier (provisional number 0082, not assigned, not applied): pins and byte derivation from the staged carrier, status, one apply on populated Events with exact rows preserved, refusals before any write, the numbered guard run raw, atomicity, a lost response that still landed, an unreadable landing, marker drift committed and not accepted, and the classifier on real reads."
 },
 "d1-migration-window-v82.mjs": {
  "suite": "core",
  "note": "AIR-951. The shared operator window v82 to v83 for the Letterboxd resource-class cooldown carrier (number 0083 assigned, not applied): pins and reference, status, one apply on populated cooldown and control rows with every row preserved, refusals before any write, changed or extra dependent objects refused whole, atomicity, a lost response that still landed, a concurrent legal extension accepted, control drift committed and not accepted, and the classifier on real reads."
 },
 "d1-migration-window-v83.mjs": {
  "suite": "core",
  "note": "AIR-926. The shared operator window v83 to v86 for the numbered P8 package 0084-0086: pins and reference, status, one apply that keeps every recovery row, stop at 84, refusals before any write, alias conflict refused before the rebuild, atomicity, a lost response that still landed, and an unreadable landing."
 },
 "d1-migration-window-v86.mjs": {
  "suite": "core",
  "note": "AIR-800. The shared operator window v86 to v87 for numbered 0087 (Events publication split DROP, assigned, not applied): pins and reference, status, one apply that keeps carrier rows and the Events marker, refusals before any write including a non-empty family, atomicity, a lost response that still landed, and an unreadable landing."
 },
 "d1-migration-window-v87.mjs": {
  "suite": "core",
  "note": "AIR-738. The shared operator window v87 to v88 for numbered 0088 (inert Catalog Enrichment episode schema, assigned, not applied): pins and reference, status, one apply that writes no episode row, concurrent ticks as a fact not a stop, refusals before any write, atomicity, a lost response that still landed, and an unreadable landing. AIR-739 is not this window."
 },
 "d1-migration-window-v88.mjs": {
  "suite": "core",
  "note": "AIR-913. The shared operator window v88 to v89 for numbered 0089 (nullable personal_sync_run.working_json, assigned, not applied): pins and reference, status, one apply that preserves the sync-run row and writes no payload, refusals before any write, atomicity, a lost response that still landed, and an unreadable landing."
 },
 "d1-migration-window-v89.mjs": {
  "suite": "core",
  "note": "AIR-913. The shared operator window v89 to v90 for numbered 0090 (empty personal_import_chunk_candidates, assigned, not applied; 0089 must already be applied): pins and reference, status, one apply that leaves the table empty, refusals before any write, atomicity, and a lost response that still landed."
 },
 "d1-migration-window-v90.mjs": {
  "suite": "core",
  "note": "AIR-976. The shared operator window v90 to v91 for numbered 0091 (nullable published_epg_generation.discovery_replayed_at, assigned, not applied; 0090 must already be applied): pins and reference, status, one atomic apply that preserves a populated generation table and writes no mark, refusals before any write, a natural Discovery mark read back after landing, lost-response classification."
 },
 "migration-0091-discovery-replayed-mark.mjs": {
  "suite": "core",
  "note": "AIR-976. Numbered 0091 nullable published_epg_generation.discovery_replayed_at: staged carrier equality, refusals (wrong predecessor, partial schema, repeat, missing trigger or table), populated v90 preserved with every index and trigger unchanged, the delivered Finds reader on both schemas, no backfill, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v91.mjs": {
  "suite": "core",
  "note": "AIR-982. The shared operator window v91 to v92 for numbered 0092 (inert derived Person search index, assigned, not applied; 0091 must already be applied): pins and reference, status, one atomic apply that preserves rows and leaves the marker closed, refusals before any write, writer units read back after landing, lost-response classification."
 },
 "migration-0092-person-search-index.mjs": {
  "suite": "core",
  "note": "AIR-982. Numbered 0092 derived Person search index: staged carrier equality, refusals (wrong predecessor, partial schema, repeat, missing trigger), populated v91 preserved, closed marker row, drop recovery, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v92.mjs": {
  "suite": "core",
  "note": "AIR-1007. The shared operator window v92 to v93 for numbered 0093 (nullable Stage C row fields, assigned, not applied; 0092 must already be applied): pins and reference, status, one atomic apply that preserves rows, refusals before any write, a field filled after landing read back, lost-response classification."
 },
 "migration-0093-personal-stage-c-fields.mjs": {
  "suite": "core",
  "note": "AIR-1007. Numbered 0093 Stage C row fields: staged carrier equality, refusals (wrong predecessor, partial schema, repeat, missing trigger or table), populated v92 preserved, no backfill, CHECKs, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v93.mjs": {
  "suite": "core",
  "note": "AIR-1015. The shared operator window v93 to v94 for numbered 0094 (Monitor control state, assigned, not applied; 0093 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0094-monitor-control-state.mjs": {
  "suite": "core",
  "note": "AIR-1015. Numbered 0094 Monitor control state: staged carrier equality, refusals (wrong predecessor, partial schema, repeat, missing trigger, incomplete 0093), no existing object changed, seed row, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v95.mjs": {
  "suite": "core",
  "note": "AIR-1035. The shared operator window v95 to v96 for numbered 0096 (film.personal_updated_at, assigned, not applied; 0095 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "air-1035-recent-sort.mjs": {
  "suite": "core",
  "note": "AIR-1035. «Недавно изменялись» order of the Film search reader, the writers of film.personal_updated_at, behaviour before 0096 and the one-off backfill."
 },
 "migration-0096-film-personal-updated-at.mjs": {
  "suite": "core",
  "note": "AIR-1035. Numbered 0096 film.personal_updated_at: refusals, no other object changed, no backfill, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v94.mjs": {
  "suite": "core",
  "note": "AIR-1047. The shared operator window v94 to v95 for numbered 0095 (film anticipation, assigned, not applied; 0094 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0095-film-anticipation.mjs": {
  "suite": "core",
  "note": "AIR-1047. Numbered 0095 film anticipation: refusals (wrong predecessor, partial schema, repeat, missing trigger, incomplete 0094), no existing object changed, constraints, no backfill, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v96.mjs": {
  "suite": "core",
  "note": "AIR-1057. The shared operator window v96 to v97 for numbered 0097 (Discovery archive head columns, assigned, not applied; 0096 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0097-discovery-archive-head.mjs": {
  "suite": "core",
  "note": "AIR-1057. Numbered 0097 Discovery archive head columns: design DDL equality, pin, refusals (version 95, partial schema, repeat, missing trigger, table, marker row or 0096 object), populated marker preserved, constraints, defaults r2, no downgrade. Assignment is not an apply GO."
 },
  "d1-migration-window-v108.mjs": {
  "suite": "core",
  "note": "AIR-891. The shared operator window v108 to v109 for numbered 0109 (Predictions serving marker; 0108 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "d1-migration-window-v107.mjs": {
   "suite": "core",
   "note": "AIR-1115. The shared operator window v107 to v108 for numbered 0108 (Person name check storage; 0107 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
  },
  "d1-migration-window-v106.mjs": {
   "suite": "core",
   "note": "AIR-946. The shared operator window v106 to v107 for numbered 0107 (pending enrichment signal index; 0106 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
  },
  "migration-0109-prediction-serving-marker.mjs": {
  "suite": "core"
 },
 "migration-0108-person-name-check.mjs": {
   "suite": "core",
   "note": "AIR-1115. Numbered 0108 Person name check storage (ADR 0296): refusals (version 106, missing contract, trigger or predecessor, taken names, repeat), two empty STRICT tables and their constraints, no downgrade. Assignment is not an apply GO."
  },
  "owner-settings.mjs": {
   "suite": "core",
   "note": "ADR 0291 amendment 5. Numbered 0114, the owner settings store and history, the owner-only write route and the defaults without the table."
  },
  "migration-0113-film-catalog-removal.mjs": {
   "suite": "core",
   "note": "AIR-1195. Numbered 0113 catalogue removal decisions (ADR 0311): refusals, the objects, append only, one open remove per Film, no downgrade."
  },
  "migration-0112-person-footer-counts.mjs": {
   "suite": "core",
   "note": "AIR-1184. Numbered 0112 Person footer counts: refusals, the staged statements unchanged, sixteen objects, no backfill, no downgrade."
  },
  "migration-0111-catalog-enrichment-attention-index.mjs": {
   "suite": "core",
   "note": "AIR-1181. Numbered 0111 attention index: refusals (version 109, missing contract, trigger or predecessor, taken name, repeat), one partial index, no downgrade."
  },
  "migration-0107-enrichment-signal-pending.mjs": {
   "suite": "core",
   "note": "AIR-946. Numbered 0107 enrichment_signal_pending: refusals (version 105, missing contract, trigger or predecessor, taken name, repeat), one partial index and its plan, no downgrade. Assignment is not an apply GO."
  },
  "d1-migration-window-v105.mjs": {
   "suite": "core",
   "note": "AIR-1132. The shared operator window v105 to v106 for numbered 0106 (airing history; 0105 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
  },
  "migration-0106-airing-history.mjs": {
   "suite": "core",
   "note": "AIR-1132. Numbered 0106 airing_history: refusals (version 104, missing contract, trigger or predecessor, taken names, repeat), one empty STRICT table and two indexes, no downgrade. Assignment is not an apply GO."
  },
  "airing-history.mjs": {
   "suite": "core",
   "note": "AIR-1132 / ADR 0298. Airing history capture in the pointer batch (inert without the table, outgoing started slots, latest capture wins, never blocks a publication) and the gated one-off backfill."
  },
  "published-epg-prune.mjs": {
  "suite": "core",
  "note": "AIR-1202 / ADR 0314. Bounded deletion of old published generations: off by default, kept set, history proof, partial steps, re-check inside the batch, never throws."
 },
 "airing-history-attach-from-key.mjs": {
   "suite": "core",
   "note": "AIR-1278. The --from-key attach of rows whose key has no attached row: typed key identity through the shared resolver, conflicting, ambiguous, refuted and cyclic claims stay NULL, removed Films keep history, capture and identity races write nothing, resume and revert."
  },
 "airing-history-attach.mjs": {
   "suite": "core",
   "note": "AIR-1132. The gated one-off attach of unattached airing_history rows on the real migration chain: only unambiguous keys, dry run writes nothing, bounded statements seeking the primary key, resumable, verified, revertible from its manifest."
  },
  "d1-migration-window-v104.mjs": {
   "suite": "core",
   "note": "AIR-1134. The shared operator window v104 to v105 for numbered 0105 (person subscriptions; 0104 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
  },
  "migration-0105-person-subscription.mjs": {
   "suite": "core",
   "note": "AIR-1134. Numbered 0105 person_subscription: refusals (version 103, missing contract, trigger or predecessor shape, taken name, repeat), one empty STRICT table only, no foreign key, constraints, no downgrade. Assignment is not an apply GO."
  },
 "d1-migration-window-v103.mjs": {
  "suite": "core",
  "note": "AIR-1065. The shared operator window v103 to v104 for numbered 0104 (retire the legacy projector tables and the enrichment row of projection_run; 0103 must already be applied): pins and reference, status, one atomic apply, refusals before any write, live projection_run rows kept, lost-response classification."
 },
 "migration-0127-retire-catalog-enrichment-film-scopes.mjs": {
  "suite": "core",
  "note": "AIR-822. Numbered 0127: refusals (wrong version, partial shape, flag off, held row, referencing object, repeat), only the retired objects removed, kept triggers work, merge before and after. Assignment is not an apply GO."
 },
 "migration-0104-retire-legacy-projector-tables.mjs": {
  "suite": "core",
  "note": "AIR-1065. Numbered 0104: refusals (wrong version, partial shape, open window, live or unreadable lease, fence row, referencing objects, repeat), only the three tables and one row removed, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v102.mjs": {
  "suite": "core",
  "note": "AIR-1040. The shared operator window v102 to v103 for numbered 0103 (retire the empty ratings_view and ratings_document; 0102 must already be applied): pins and reference, status, one atomic apply, refusals before any write including a non-empty table, a row arriving after preflight, lost-response classification."
 },
 "migration-0103-retire-ratings-document-view.mjs": {
  "suite": "core",
  "note": "AIR-1040. Numbered 0103: refusals (wrong version, missing predecessor, non-empty table, other referencing objects, repeat), only the two tables and their indexes dropped, no other row changed, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v101.mjs": {
  "suite": "core",
  "note": "AIR-1096. The shared operator window v101 to v102 for numbered 0102 (owner favourite channels, assigned, not applied; 0101 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "channel-favourites.mjs": {
  "suite": "core",
  "note": "AIR-1097, ADR 0294. The favourite-channel routes of the built Worker on scratch sqlite: list, idempotent add and remove, guards, the typed 503 before migration 0102."
 },
 "migration-0102-channel-favourite.mjs": {
  "suite": "core",
  "note": "AIR-1096. Numbered 0102 channel_favourite: refusals (version 100, missing contract, trigger or predecessor object, taken name, repeat), one empty STRICT table only, constraints, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v100.mjs": {
  "suite": "core",
  "note": "AIR-1077. The shared operator window v100 to v101 for numbered 0101 (Letterboxd archive import storage, not applied; 0100 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0101-letterboxd-archive-import.mjs": {
  "suite": "core",
  "note": "AIR-1077. Numbered 0101 archive import storage: refusals (version 99, missing contract, trigger or predecessor index, taken name, repeat), five STRICT tables, two indexes and one seed row only, a synthetic archive read by the built engine fits, one active job, constraints, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v99.mjs": {
  "suite": "core",
  "note": "AIR-946. The shared operator window v99 to v100 for numbered 0100 (catalog_enrichment_state occupancy index, assigned, not applied; 0099 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0100-catalog-enrichment-occupancy-index.mjs": {
  "suite": "core",
  "note": "AIR-946. Numbered 0100 occupancy partial index: pin, refusals, rows preserved, no downgrade, the statements the drain and Monitor send use the index with unchanged results. Assignment is not an apply GO."
 },
 "d1-migration-window-v98.mjs": {
  "suite": "core",
  "note": "AIR-1068. The shared operator window v98 to v99 for numbered 0099 (Notification Center stage 1 tables, assigned, not applied; 0098 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0099-notification-center.mjs": {
  "suite": "core",
  "note": "AIR-1068. Numbered 0099 Notification Center stage 1 tables: refusals (version 97, missing contract or trigger, taken name, repeat), five STRICT tables and two indexes only, constraints, no person_subscription, no downgrade. Assignment is not an apply GO."
 },
 "d1-migration-window-v97.mjs": {
  "suite": "core",
  "note": "AIR-946. The shared operator window v97 to v98 for numbered 0098 (person_key_claim person_id index, assigned, not applied; 0097 must already be applied): pins and reference, status, one atomic apply, refusals before any write, lost-response classification."
 },
 "migration-0098-person-key-claim-by-person.mjs": {
  "suite": "core",
  "note": "AIR-946. Numbered 0098 person_key_claim person_id index: pin, refusals, claims preserved, no downgrade, and the query plan of the membership writer claim deletes uses the index. Assignment is not an apply GO."
 },
 "notification-reconciler.mjs": {
  "suite": "core",
  "note": "AIR-1070, ADR 0291. The Notification Center reconciling step on the real migration chain: episodes and covered days, silent baseline and rebaseline, anticipated and find, personal facts, merged Films, overlapping passes, the built Worker hourly tick."
 },
 "notification-person.mjs": {
  "suite": "core",
  "note": "AIR-1135, ADR 0291 stage 2. The Person bell: inert without the table of 0105, the person reason (silent episodes, unwatched only, merged Persons and Films, repeats, pauses), the POST step that never writes the pass row, the routes and the settings entry."
 },
 "notification-api.mjs": {
  "suite": "core",
  "note": "AIR-1072, ADR 0291. The Notification Center routes of the built Worker: feed pages, unread count, merged Films, current availability, GET writes nothing, POST guards, read state and settings."
 },
 "notification-ui.mjs": {
  "suite": "core",
  "note": "AIR-1073, ADR 0291. The Notification Center UI against a mocked API: nothing drawn or written when the feed route answers 404, explicit read state, the two type settings, escaping, film.id links; the built Worker serves /notifications."
 },
 "anticipation-events.mjs": {
  "suite": "core",
  "note": "AIR-1066. One Event per bell change in the same D1 batch: repeats, automatic removal and a lost reply publish nothing more; an Event failure changes nothing."
 },
 "film-anticipation.mjs": {
  "suite": "core",
  "note": "AIR-1047/AIR-1049, ADR 0285. The active predicate (dates, epoch, timestamp formats, Madrid midnight and DST), writes, merge rule, routes, the manual mark delete and the Diary writer on scratch sqlite."
 },
 "events-d1-http-env.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. world() is about 31 ms per call on a cached migration; the limited D1 stand-in calls now use the persistent SQLite helper through an explicit limit tuple (36 s to 10 s). Every assertion is unchanged."
 },
 "event-authority-switch.mjs": {
  "suite": "core"
 },
 "events-owed-census.mjs": {
  "suite": "core"
 },
 "event-final-pass-closure.mjs": {
  "suite": "core"
 },
 "events-authority-switch-operator.mjs": {
  "suite": "core"
 },
 "events-history-command-deadline.mjs": {
  "suite": "core"
 },
 "discovery-ledger-census-operator.mjs": {
  "suite": "core"
 },
 "discovery-ledger-drain-window.mjs": {
  "suite": "core"
 },
 "discovery-ledger-drain-operator.mjs": {
  "suite": "core"
 },
 "discovery-notice-closed-window.mjs": {
  "suite": "core"
 },
 "stage-a-consumed.mjs": {
  "suite": "core"
 },
 "attach-shows.mjs": {
  "suite": "core"
 },
 "finds-page-read.mjs": {
  "suite": "core"
 },
 "finds-parity.mjs": {
  "suite": "core"
 },
 "finds-film-id-seed.mjs": {
  "suite": "core"
 },
 "started-window-d1.mjs": {
  "suite": "core"
 },
 "events-admission-operator.mjs": {
  "suite": "core"
 },
 "events-history-import-bound-transport.mjs": {
  "suite": "core"
 },
 "events-d1-switch-scroll.mjs": {
  "suite": "core"
 },
 "event-write-admission.mjs": {
  "suite": "core"
 },
 "events-size-bounds.mjs": {
  "suite": "core"
 },
 "prediction-event-visibility-d1.mjs": {
  "suite": "core"
 },
 "prediction-p17e-bundle.mjs": {
  "suite": "core"
 },
 "prediction-p17e-bundle-lib.mjs": {
  "suite": "support",
  "note": "AIR-921 library: the real built Worker bundle in dormant / unwired / test-seam variants and the migrated D1 world with legacy and 0064 prediction rows. Executing this file runs no check; prediction-p17e-*.mjs import it."
 },
 "prediction-p17e-reachability.mjs": {
  "suite": "support",
  "note": "AIR-921 library: the static half of the no-reachable-new-branch proof shared by the P2/P5/P17 module tests. Executing this file runs no check."
 },
 "prediction-p17e-route-sweep.mjs": {
  "suite": "core"
 },
 "prediction-p17e-readiness-route.mjs": {
  "suite": "core"
 },
 "prediction-p17e-profile.mjs": {
  "suite": "split",
  "kind": "performance",
  "timeoutMs": 600000,
  "timeoutNote": "AIR-983: nightly limit of this file only (default 300000). Measured: 288 s on a green CI run (50919941082) and over 300 s on the next one (50926082859) on the same code, 455 s locally; the time is three production-scale fixture builds (9,300, 18,800 and 21,000 rows, each with about 4,000 real P2 writer commits) and about twenty child profiles, the film_id live-heap runs (GC at every statement) taking about half of it. No repeated fixture, bundle or migration work was found (one replay of the migration chain is under 1 s). 600 s is about twice the CI duration; the file keeps every assertion and its scale.",
  "note": "AIR-921. Core: the profiler's --route option reads the bundle's seam line. Scenario prediction-p17e-production-size: whole-endpoint heap, CPU, wall, statement, D1 invocation and row profiles of the footer at 9,300 and 21,000 candidates, admin health, Limb and identity-work (each under 1,000 D1 invocations), on the legacy and the simulated film_id route of the built Worker. The correctness of both routes is in prediction-p17e-bundle.mjs and prediction-p17e-route-sweep.mjs."
 },
 "prediction-view-reader.mjs": {
  "suite": "core"
 },
 "run-record-event-visibility-d1.mjs": {
  "suite": "core"
 },
 "discovery-event-visibility-d1.mjs": {
  "suite": "core"
 },
 "taste-profile-event-d1.mjs": {
  "suite": "core"
 },
 "taste-profile-event-d1-producer.mjs": {
  "suite": "core"
 },
 "event-authority.mjs": {
  "suite": "core"
 },
 "event-authority-lib.mjs": {
  "suite": "core"
 },
 "events-0074-fixture.mjs": {
  "suite": "core"
 },
 "migration-0062-event-authority.mjs": {
  "suite": "core"
 },
 "event-history-import-schema.mjs": {
  "suite": "core"
 },
 "event-history-import-manifest-candidate.mjs": {
  "suite": "core"
 },
 "event-history-import.mjs": {
  "suite": "core"
 },
 "event-history-import-mapper.mjs": {
  "suite": "core"
 },
 "event-history-import-transport.mjs": {
  "suite": "core"
 },
 "event-history-import-client.mjs": {
  "suite": "core"
 },
 "event-history-import-lib.mjs": {
  "suite": "support",
  "note": "AIR-793 library: an in-memory stand-in for the read-only R2 listing and conditional read, and a scratch D1 over every real migration. Executing this file runs no check; the event-history-import tests and tests/events-history-map.mjs import it."
 },
 "events-per-tick-cohort.mjs": {
  "suite": "core"
 },
 "events-per-tick-historical-fixtures.mjs": {
  "suite": "support",
  "note": "AIR-928 library: frozen historical bodies of the retired Catalog Enrichment per-tick Event (provenance in the file). Executing it runs no check; the per-tick cohort, retirement and importer mapper tests import it."
 },
 "events-per-tick-r2-cleanup.mjs": {
  "suite": "core"
 },
 "events-per-tick-d1-retire.mjs": {
  "suite": "core"
 },
 "events-per-tick-retirement.mjs": {
  "suite": "core"
 },
 "events-history-map.mjs": {
  "suite": "core"
 },
 "events-history-import-parity-retry.mjs": {
  "suite": "core",
  "note": "AIR-720 parity-only read guard of the Events history import operator: read-only request proof, bounded retry of transient R2/D1 read failures, retry budget, deadline, permanent errors never retried, unchanged other commands. Offline: scratch D1 and an in-memory R2 behind a fake fetch."
 },
 "events-history-tail-inventory.mjs": {
  "suite": "core",
  "note": "AIR-720 read-only tail inventory of events/items/ and events/pub/ for the post-switch check: complete bounded listing, deterministic digests, baseline comparison (added/removed/changed), tampered baselines refused, private exclusive files. Offline fake R2 list client; no D1."
 },
 "events-history-import-driver.mjs": {
  "suite": "core",
  "note": "AIR-795 driver: the dormant events-history-import-production operator over the delivered library on a scratch D1 and the in-memory R2 stand-in (argument gates, partial/resume sweeps, owner decisions, late object, parity/readiness). No production read or write."
 },
 "receipt-effect-measurement-0063-production.mjs": {
  "suite": "core"
 },
 "migration-0067-producer-ledger.mjs": {
  "suite": "core"
 },
 "migration-0068-prediction-control.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v67.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v68.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v69.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v70.mjs": {
  "suite": "core"
 },
 "d1-migration-window-v71.mjs": {
  "suite": "core"
 },
 "event-record-reader.mjs": {
  "suite": "core"
 },
 "letterboxd-slot-close-d1-events.mjs": {
  "suite": "core"
 },
 "letterboxd-slot-event-route.mjs": {
  "suite": "core"
 },
 "worker-bundle-contract.mjs": {
  "suite": "core"
 },
 "worker-bundle.mjs": {
  "suite": "support",
  "note": "AIR-989 library: the built Worker bundle (build.mjs) built once per run into a verified run root and reused read-only. Executing this file runs no check; tests/worker-bundle-contract.mjs does."
 },
 "worker-events-route.mjs": {
  "suite": "core"
 },
 "events-c2-rehearsal.mjs": {
  "suite": "core"
 },
 "events-d1-presentation.mjs": {
  "suite": "core"
 },
 "epg-lifecycle-d1-route.mjs": {
  "suite": "core"
 },
 "started-events-d1.mjs": {
  "suite": "core"
 },
 "on-hold-migration-queue.mjs": {
  "suite": "core"
 },
 "on-hold-chain.mjs": {
  "suite": "support",
  "note": "AIR-770 library: the historical chain (active files up to 0057 plus the on-hold files by their original numbers) that the dormant Watchlist handoff, acknowledgement and repair-outcome proofs build. Executing this file runs no check; those tests import it."
 },
 "film-metadata-provenance.mjs": {
  "suite": "core"
 },
 "migration-0049-film-metadata-provenance.mjs": {
  "suite": "core"
 },
 "migration-0047-catalog-enrichment.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-plan.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-store.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-units-scoped.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-units.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-sources.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-producer.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-dead-tmdb.mjs": {
  "suite": "core"
 },
 "film-external-id-conflict-seek.mjs": {
  "suite": "core"
 },
 "air-946-cas-probes.mjs": {
  "suite": "core"
 },
 "air-965-receipt-probe.mjs": {
  "suite": "core",
  "note": "AIR-965: the receipt operation-key compatibility probe scans sqlite_master once and keeps ready/absent/invalid fail-closed classification."
 },
 "production-operator-support.mjs": {
  "suite": "core"
 },
 "air-968-schema-probes.mjs": {
  "suite": "core",
  "note": "AIR-968: Discovery, Watchlist and fence schema probes scan sqlite_master once and reuse only a positive answer inside an existing operation-scoped gateReuse."
 },
 "discovery-archive-head-writer.mjs": {
  "suite": "core",
  "note": "AIR-1059, AIR-1061. The writer and the 409 guards on the D1 archive head: CAS, lost response, replay, race, and fail closed on every state other than d1."
 },
 "r2-snapshot-export-archive-head.mjs": {
  "suite": "core",
  "note": "AIR-1059. The snapshot fence follows the D1 archive head revision after the cutover."
 },
 "discovery-archive-fail-closed.mjs": {
  "suite": "core"
 },
 "discovery-ledger-archive-optout.mjs": {
  "suite": "core"
 },
 "discovery-recovery-archive-optout.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-drain.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-946 O4b. Core: the publication-window answers, including several live stages, a null or expired claim, the lease fallback and a failed probe. Scenario epg-publication-window: 2,000 finished stages, the current MAX, ORDER BY LIMIT 1, and the same statements after migrations/staged/published-epg-stage-live-claim.sql on a copy. The nightly suite records those VM steps. Core does not require a cost."
 },
 "catalog-credits-census.mjs": {
  "suite": "core"
 },
 "catalog-credits-census-production.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-credits-follow-source.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-credits-namespace.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-d7-sla.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-due-head.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-due-order.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-film-throw.mjs": {
  "suite": "core"
 },
 "bundle-undefined-names.mjs": {
  "suite": "core"
 },
 "worker-bundle-scope-names.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-signal-scan.mjs": {
  "suite": "core"
 },
 "catalog-read-programme-footer-narrow.mjs": {
  "suite": "core"
 },
 "published-epg-finds-member-plan.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-catchup-marked-preference.mjs": {
  "suite": "core"
 },
 "person-key-claim-plan.mjs": {
  "suite": "core"
 },
 "person-name-link-backlog-plan.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-universal-apply-candidate.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-universal.mjs": {
  "suite": "core"
 },
 "personal-facts-support.mjs": {
  "suite": "support",
  "note": "AIR-836 shared fixtures of the Personal relational facts tests"
 },
 "personal-g1-numbered.mjs": {
  "suite": "support",
  "note": "AIR-900 verbatim carrier sections of the numbered 0073 file and the predecessor chain, shared by the Personal and listing-evidence tests"
 },
 "personal-facts-writer.mjs": {
  "suite": "core"
 },
 "personal-g1-window.mjs": {
  "suite": "core"
 },
 "personal-g1-candidate.mjs": {
  "suite": "core"
 },
 "personal-g1-admitted-tree.mjs": {
  "suite": "non-functional",
  "kind": "rehearsal",
  "note": "Re-runs the candidate and window suites on a scratch admitted tree. Core keeps admitted bytes, carrier retirement and the window contract in personal-g1-candidate.mjs and personal-g1-window.mjs."
 },
 "personal-facts-reader.mjs": {
  "suite": "core"
 },
 "personal-reassignment.mjs": {
  "suite": "core"
 },
 "personal-control.mjs": {
  "suite": "core"
 },
 "personal-control-support.mjs": {
  "suite": "support",
  "note": "AIR-841 shared fixtures of the Personal Stage C control tests"
 },
 "personal-consumer-exits.mjs": {
  "suite": "core"
 },
 "personal-g5-final.mjs": {
  "suite": "core"
 },
 "personal-baseline.mjs": {
  "suite": "core"
 },
 "personal-stage-c-route.mjs": {
  "suite": "core"
 },
 "personal-stage-b-route.mjs": {
  "suite": "core"
 },
 "personal-stage-a-retirement.mjs": {
  "suite": "core"
 },
 "personal-stage-a-link-fence.mjs": {
  "suite": "core"
 },
 "personal-stage-b-retirement.mjs": {
  "suite": "core"
 },
 "personal-diary.mjs": {
  "suite": "core"
 },
 "personal-guards.mjs": {
  "suite": "core"
 },
 "personal-retired-tables.mjs": {
  "suite": "core"
 },
 "personal-aggregate.mjs": {
  "suite": "core"
 },
 "personal-consumers.mjs": {
  "suite": "core"
 },
 "personal-consumer-route.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-settings.mjs": {
  "suite": "core"
 },
 "admin-film-metadata-api.mjs": {
  "suite": "core"
 },
 "d1-cost.mjs": {
  "suite": "core"
 },
 "d1-pacing.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-workflow.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-workflow-orchestration-failure.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-letterboxd-credits.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-monitor.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-monitor-plan.mjs": {
  "suite": "core",
  "note": "The Monitor attention aggregates read the 0111 partial index, not the whole state table."
 },
 "catalog-enrichment-events.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-d1-delivery.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-episode-lib.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-episode-d1.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-episode-admission.mjs": {
  "suite": "core"
 },
 "migration-0066-tick-pending-due.mjs": {
  "suite": "core"
 },
 "availability-source-refs.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Exact cap ends, the statement-limit boundary, resume and rollback stay in core. The step sweeps, the 10-byte statement walk and the 1,665-film payload run nightly."
 },
 "availability-source-refs-apply-candidate.mjs": {
  "suite": "core"
 },
 "availability-binding.mjs": {
  "suite": "core"
 },
 "availability-binding-discovery.mjs": {
  "suite": "core"
 },
 "availability-reader.mjs": {
  "suite": "core"
 },
 "availability-section.mjs": {
  "suite": "core"
 },
 "availability-window.mjs": {
  "suite": "core"
 },
 "guide-route.mjs": {
  "suite": "core"
 },
 "guide-window.mjs": {
  "suite": "core"
 },
 "identity-set-parity.mjs": {
  "suite": "core"
 },
 "availability-parity.mjs": {
  "suite": "core",
  "note": "AIR-852. The one-purpose E4 parity tool against the resolver, binder and reader on the migrated schema. Deleted with the tool by the bridge retirement (AIR-858)."
 },
 "migration-0088-catalog-enrichment-episode.mjs": {
  "suite": "core",
  "note": "AIR-738. Numbered 0088 inert Catalog Enrichment episode schema: staged carrier equality, refusals, inert apply, closed constraints, open-once, sealed and keep triggers, owed index SEARCH. Assignment is not an apply GO."
 },
 "migration-0089-personal-sync-run-working.mjs": {
  "suite": "core",
  "note": "AIR-913. Numbered 0089 nullable personal_sync_run.working_json: staged carrier equality, refusals, inert apply, preserved row, CHECK, no downgrade. Assignment is not an apply GO."
 },
 "migration-0090-personal-import-chunk-candidates.mjs": {
  "suite": "core",
  "note": "AIR-913. Numbered 0090 empty personal_import_chunk_candidates: staged carrier equality, refusals including a version 89 database without working_json, inert empty apply, CHECK, write-once key, no downgrade. Assignment is not an apply GO."
 },
 "monitor-control-state-schema.mjs": {
  "suite": "core",
  "note": "AIR-1015 (ADR 0272 N1): the staged unnumbered Monitor control-state carrier on the real migration chain: additive apply, seeded control row, second apply refused, constraints of both tables."
 },
 "staged-watchlist-discovery-receipts.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-activation.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-events-ui.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-wake.mjs": {
  "suite": "core"
 },
 "catalog-enrichment-recorded-tmdb.mjs": {
  "suite": "core"
 },
 "migration-0050-discovery-enrichment.mjs": {
  "suite": "core"
 },
 "migration-0053-provenance-other-language.mjs": {
  "suite": "core"
 },
 "migration-0054-retire-identity-assertion.mjs": {
  "suite": "core"
 },
 "person-enrichment-activation.mjs": {
  "suite": "core"
 },
 "person-enrichment-activation-production.mjs": {
  "suite": "core"
 },
 "upstream-cooldown.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-cooldown-cascade.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-resource-class.mjs": {
  "suite": "core"
 },
 "upstream-cooldown-resource-class.mjs": {
  "suite": "core"
 },
 "upstream-cooldown-resource-class-package.mjs": {
  "suite": "core"
 },
 "upstream-cooldown-cascade.mjs": {
  "suite": "core"
 },
 "upstream-cooldown-callers.mjs": {
  "suite": "core"
 },
 "removal-ratings-cooldown.mjs": {
  "suite": "core"
 },
 "upstream-cooldown-mode-production.mjs": {
  "suite": "core"
 },
 "film-aggregate-resolver.mjs": {
  "suite": "core"
 },
 "film-aggregate-resolver-pair-veto.mjs": {
  "suite": "core"
 },
 "sha256-sync.mjs": {
  "suite": "core"
 },
 "film-aggregate-bundle.mjs": {
  "suite": "core"
 },
 "film-aggregate-bundle-scope.mjs": {
  "suite": "core"
 },
 "film-aggregate-prediction-route.mjs": {
  "suite": "core"
 },
 "film-history-prediction-route.mjs": {
  "suite": "core"
 },
 "film-aggregate-route-audit.mjs": {
  "suite": "core"
 },
 "prediction-lid-only-exclusion.mjs": {
  "suite": "core"
 },
 "lid-only-consumers.mjs": {
  "suite": "core"
 },
 "prediction-lid-only-merge.mjs": {
  "suite": "core"
 },
 "film-readiness.mjs": {
  "suite": "core"
 },
 "canonical-poster-verdict.mjs": {
  "suite": "core"
 },
 "canonical-poster-read.mjs": {
  "suite": "core"
 },
 "canonical-poster-surface.mjs": {
  "suite": "core"
 },
 "film-history-aggregate.mjs": {
  "suite": "core"
 },
 "film-history-personal.mjs": {
  "suite": "core"
 },
 "film-history-sources.mjs": {
  "suite": "core"
 },
 "film-history-work.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Parity, caps, cursor, version and refusal stay in core. The RSS child and the dense history it measures run nightly."
 },
 "film-enrichment-d0-boundary.mjs": {
  "suite": "core"
 },
 "film-enrichment-d1-measurement.mjs": {
  "suite": "core"
 },
 "film-enrichment-d3-measured-writer-scoped.mjs": {
  "suite": "core"
 },
 "film-enrichment-d3-measured-writer.mjs": {
  "suite": "core",
  "note": "AIR-948 audit: retain. The 3,000-receipt and 5,000-outcome rows prove the lifetime counts and the additive migration. Timings are logged, not asserted."
 },
 "film-enrichment-d4-gate-flip.mjs": {
  "suite": "core"
 },
 "canonical-readiness-classes.mjs": {
  "suite": "core"
 },
 "canonical-readiness-classes-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Fifteen child processes, one per one-rule mutant of canonical-readiness-classes.js. The functional classification stays in canonical-readiness-classes.mjs."
 },
 "canonical-receipted-writers-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-receipted-writers.mjs": {
  "suite": "core"
 },
 "canonical-receipts-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "canonical-receipts.mjs": {
  "suite": "core"
 },
 "card-ux.mjs": {
  "suite": "core"
 },
 "catalog-availability-writes.mjs": {
  "suite": "core"
 },
 "catalog-available-title-fence.mjs": {
  "suite": "core"
 },
 "catalog-available-retention-contract.mjs": {
  "suite": "core"
 },
 "catalog-available-retention.mjs": {
  "suite": "non-functional",
  "kind": "performance",
  "note": "The WeakRef lifetime check re-executes under --expose-gc. Finds route equivalence on a small fixture stays in catalog-available-field-bytes.mjs.",
  "parked": "AIR-983 owner decision of 21 Dec 2026: the file fails at line 33 (`released marks the composed maps`, a stale instrumentation seam) and its repair was deferred by the owner in AIR-948 (16 Dec 2026). It stays in the repository unchanged and is not run by the nightly. Return condition: AIR-948 resumed or an owner decision; then delete this field."
 },
 "catalog-available-fields.mjs": {
  "suite": "core"
 },
 "catalog-available-metadata-parity.mjs": {
  "suite": "core",
  "note": "Real canonical reader. Full admission metadata and the narrowed identity-plus-rich read answer the same Finds body, including a legacy lid, a non-airing claim, a blocked lid and the scoped branch."
 },
 "catalog-available-field-bytes.mjs": {
  "suite": "core"
 },
 "catalog-available-field-bytes-lib.mjs": {
  "suite": "support",
  "note": "Shared Finds field-projection fixture. Executing this file runs no check. The four-admission route check and the production measurement import it."
 },
 "catalog-available-field-bytes-production.mjs": {
  "suite": "non-functional",
  "kind": "performance",
  "note": "14 653 admissions, forced GC, and the serialized-byte and heap comparison. Route equivalence on four admissions stays in catalog-available-field-bytes.mjs."
 },
 "catalog-available-ratings-overlay.mjs": {
  "suite": "core"
 },
 "catalog-available-user-facts.mjs": {
  "suite": "core"
 },
 "catalog-available-watchlist-before-catalog.mjs": {
  "suite": "core"
 },
 "catalog-available-close-fence.mjs": {
  "suite": "core",
  "note": "AIR-903. After the title-witness UNION ALL, routeRead closes with readFenceState, not MARKER_SQL sibling probes. Title-witness stays."
 },
 "catalog-available-window-snapshot.mjs": {
  "suite": "core",
  "note": "AIR-903. GET /api/catalog/available identity SEARCH of the D1 page (filter+sort+LIMIT), never the 96h catalogFilms dump, then title uniqueness on that page. Watchlist-only filters skip the catalog snapshot."
 },
 "catalog-available.mjs": {
  "suite": "core"
 },
 "catalog-completed-d1.mjs": {
  "suite": "core"
 },
 "catalog-d1.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "The route contract stays in core. Twenty timed identity reads are scenario catalog-d1-identity-read-latency."
 },
 "catalog-film.mjs": {
  "suite": "core"
 },
 "catalog-poster-monitor.mjs": {
  "suite": "core"
 },
 "channel-finds.mjs": {
  "suite": "core"
 },
 "concert-broadcast-admission.mjs": {
  "suite": "core"
 },
 "confidence-assessment-ui.mjs": {
  "suite": "core"
 },
 "content-search.mjs": {
  "suite": "core"
 },
 "contextual-finds.mjs": {
  "suite": "core"
 },
 "continuation-diagnostics.mjs": {
  "suite": "core"
 },
 "continuous-drain.mjs": {
  "suite": "core"
 },
 "coverage-percent.mjs": {
  "suite": "core"
 },
 "hourly-tick-handoff.mjs": {
  "suite": "core"
 },
"collection-number.mjs": {
  "suite": "core",
  "note": "AIR-1262. Numbered 0129: collection.number before and after the apply over the real chain, creation order, no reuse, refusals, Worker redirect. Assignment is not an apply GO."
 },
"film-stale-prediction-input.mjs": {
  "suite": "core",
  "note": "AIR-1313 / ADR 0336. Numbered 0128: the trigger-kept table equals the computed material-change comparison after the real writers, negative cases, migration refusals and fill, same reader answer with and without the table. Assignment is not an apply GO."
 },
  "prediction-material-read-cache.mjs": {
  "suite": "core"
 },
 "prediction-rated-examples.mjs": {
  "suite": "core"
 },
 "cron-schedule-simulation.mjs": {
  "suite": "core"
 },
 "d1-adapter.mjs": {
  "suite": "core"
 },
 "d1-schema.mjs": {
  "suite": "core"
 },
 "d1-standin.mjs": {
  "suite": "core"
 },
 "daily-quality.mjs": {
  "suite": "core"
 },
 "data-health.mjs": {
  "suite": "core"
 },
 "diary-first-ratings.mjs": {
  "suite": "core"
 },
 "epg-title-glued-tail.mjs": {
  "suite": "core"
 },
 "discovery-activity.mjs": {
  "suite": "core"
 },
 "discovery-admission-bundle.mjs": {
  "suite": "core",
  "note": "Loads the generated Worker module and admits through the live Discovery hook. No globalThis policy assignment."
 },
 "discovery-admission-packed.mjs": {
  "suite": "core",
  "note": "8,312-film write stays in core. newTrips*350<60000 is a cap on round trips at a fixed 350ms model, not the runner clock. localMs is only logged."
 },
 "admin-identity-owner-action.mjs": {
  "suite": "core"
 },
 "discovery-catalog-read-census.mjs": {
  "suite": "core"
 },
 "discovery-chunk-catalog-projection.mjs": {
  "suite": "core",
  "note": "The chunk reads a projection of the catalog and the stored record of a Film only where it touches, gates or rewrites it, and persists the same decisions, admissions and shows as with every Film in full. Results, fences and refusals, not a heap target."
 },
 "discovery-chunk-ledger-descriptor.mjs": {
  "suite": "core",
  "note": "The paged chunk asks the ledger reader for its descriptor and reads no observation or show row, and persists the same decisions, admissions and shows as the chunk that read the ledger whole. Behaviour and read shape, not a heap target."
 },
 "discovery-catalog-sql-projection.mjs": {
  "suite": "core",
  "note": "A projecting catalog reader lets D1 extract the fields it needs: the same own properties and values as the parsed payload (absent, null, types, unicode), the same typed failures, names checked against a pattern. Behaviour, not a heap target."
 },
 "discovery-chunk-catalog-read-census.mjs": {
  "suite": "core"
 },
 "discovery-held-slot-read.mjs": {
  "suite": "core"
 },
 "discovery-identity-group.mjs": {
  "suite": "core"
 },
 "discovery-identity-revoke.mjs": {
  "suite": "core"
 },
 "discovery-owner-evidence.mjs": {
  "suite": "core"
 },
 "discovery-owner-evidence-schema.mjs": {
  "suite": "core"
 },
 "discovery-intent-migration-0027.mjs": {
  "suite": "core"
 },
 "discovery-authority.mjs": {
  "suite": "core"
 },
 "discovery-bounded-d1-rehearsal.mjs": {
  "suite": "core"
 },
 "discovery-bulk-replay.mjs": {
  "suite": "core",
  "note": "AIR-523 batched replay of a new generation's assigned rows. Round-trip and statement counts are asserted, wall time is not."
 },
 "discovery-chunk-failure-log.mjs": {
  "suite": "core"
 },
 "discovery-first-failure-fingerprint.mjs": {
  "suite": "core"
 },
 "discovery-recovery-classification-parity.mjs": {
  "suite": "core",
  "note": "AIR-881 review scope guard. The recovery verdict of workflowStepRecoverable equals a verbatim copy of the main@7504cc3 logic for raw and wrapped errors; the new diagnostic classes do not change it."
 },
 "discovery-metered-preflight-failure.mjs": {
  "suite": "core",
  "note": "AIR-881 review P1.2. Metered paged-path chunk failing in preflight after a replay that wrote slots: exact per-phase and per-operation prepares, requests and batches, fixed-vocabulary log, no raw text. Counts only."
 },
 "discovery-lap-progress.mjs": {
  "suite": "core",
  "note": "AIR-1005: the replay and binder laps of a new generation end within one series of 12 chunks at 50 to 300 ms per D1 round trip (virtual clock), the first page of each is guaranteed, a series is not complete while a lap is open, candidates still start and the status names why a lap stopped"
 },
 "discovery-active-replay-cost.mjs": {
  "suite": "core",
  "note": "AIR-881 review P1.3. Replay, binder and selection cost on the deployed shape (full chain, AVAILABILITY_SOURCE_REFS=on, binding module), high fanout and already committed slots. Executed requests, batch calls and batched statements are kept apart; invariants and progress only, no throughput or wall clock."
 },
 "discovery-replay-statement-cost.mjs": {
  "suite": "core",
  "note": "AIR-881 diagnostic. Metered D1 statements (reads plus batched statements) of one replay page on a new generation; counts only, no wall-clock threshold."
 },
 "discovery-replay-timeline.mjs": {
  "suite": "core",
  "note": "AIR-535 offline replay benchmark. Round trips per restored row and chunk counts under a MODELLED clock are asserted; no wall-clock or latency threshold."
 },
 "discovery-air697-readiness-clock.mjs": {
  "suite": "core"
 },
 "discovery-air697-branch2-route.mjs": {
  "suite": "core",
  "note": "AIR-697 branch 2 integrated route. The real Watchlist admission and GET /api/watchlist around a verified-but-unassigned Discovery target. No wall-clock threshold."
 },
 "discovery-bundle-slot-scan.mjs": {
  "suite": "core",
  "note": "The built Worker bundle must resolve slotScanConfirmation inside assignObservationSlots. A direct module import does not load that scope."
 },
 "discovery-bounded-drain.mjs": {
  "suite": "core"
 },
 "discovery-bounded-fence.mjs": {
  "suite": "core"
 },
 "discovery-bounded-lib.mjs": {
  "suite": "core"
 },
 "discovery-conflict-diagnostics.mjs": {
  "suite": "core",
  "note": "Typed discovery_conflict / fence classification, failedAt phase and UNIQUE category. No production read."
 },
 "discovery-chunk-budget.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Same-key reads, fences, the replay slice and the in-flight batch bound stay in core. The concurrent-versus-sequential runner ratio is scenario discovery-chunk-budget-concurrent-walk; the replay page-size duration comparison is scenario discovery-chunk-budget-replay-page."
 },
 "discovery-chunk-memory.mjs": {
  "suite": "core",
  "note": "The chunk must release inputs and keep the same decisions. That is a resource bound, not a speed target."
 },
 "discovery-decisions-read.mjs": {
  "suite": "core"
 },
 "discovery-events-d1.mjs": {
  "suite": "core"
 },
 "discovery-fault-census.mjs": {
  "suite": "core"
 },
 "discovery-events.mjs": {
  "suite": "core"
 },
 "discovery-identity-review.mjs": {
  "suite": "core"
 },
 "discovery-ledger-archive.mjs": {
  "suite": "core"
 },
 "discovery-ledger-install.mjs": {
  "suite": "core"
 },
 "discovery-ledger-split.mjs": {
  "suite": "core"
 },
 "discovery-observation-index.mjs": {
  "suite": "core"
 },
 "discovery-operational-status.mjs": {
  "suite": "core"
 },
 "discovery-paged-write.mjs": {
  "suite": "core"
 },
 "discovery-pipeline-d1-status.mjs": {
  "suite": "core"
 },
 "discovery-pipeline.mjs": {
  "suite": "core"
 },
 "discovery-production.mjs": {
  "suite": "core"
 },
 "discovery-reconsider.mjs": {
  "suite": "core"
 },
 "discovery-fast-recovery.mjs": {
  "suite": "core"
 },
 "discovery-busy-live-lease.mjs": {
  "suite": "core"
 },
 "discovery-prior-generation-e2e.mjs": {
  "suite": "core"
 },
 "discovery-prior-generation-proof.mjs": {
  "suite": "core"
 },
 "discovery-same-generation-e2e.mjs": {
  "suite": "core"
 },
 "discovery-fence-collision.mjs": {
  "suite": "core"
 },
 "discovery-airtime-retries.mjs": {
  "suite": "core",
  "note": "AIR-1219. Airing shifts do not reopen retry or terminal holds; a given-up observation is looked at again after 30 days; SQL and resolver agree."
 },
 "discovery-daytime-runs.mjs": {
  "suite": "core",
  "note": "AIR-1187. A drained series is opened again for the same programme only when a pass would take a row now; a daytime series starts no second lap."
 },
 "discovery-recovery.mjs": {
  "suite": "core"
 },
 "discovery-revalidation.mjs": {
  "suite": "core"
 },
 "discovery-seal-busy.mjs": {
  "suite": "core"
 },
 "discovery-seal-interrupted.mjs": {
  "suite": "core"
 },
 "discovery-seal-publish.mjs": {
  "suite": "core"
 },
 "discovery-seal-reads.mjs": {
  "suite": "core"
 },
 "discovery-seal-restart.mjs": {
  "suite": "core"
 },
 "discovery-seal-resume.mjs": {
  "suite": "core"
 },
 "discovery-seal-throughput.mjs": {
  "suite": "core",
  "note": "Production-sized seal stays in core. The assertions are round-trip and statement caps plus crash, fence and replay. standinWallMs is only logged."
 },
 "discovery-slot-assignment.mjs": {
  "suite": "core"
 },
 "discovery-status-memory.mjs": {
  "suite": "core",
  "note": "Operational status must not follow ledger size in statement count. Milliseconds are only logged."
 },
 "discovery-user-read-fence.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Fence, HTTP 503 and R2-fallback refusals are core. The delayed-catalog wait is gated nonFunctional."
 },
 "discovery-workflow-bundle.mjs": {
  "suite": "core"
 },
 "discovery-workflow-rollover.mjs": {
  "suite": "core"
 },
 "discovery-workflow.mjs": {
  "suite": "core"
 },
 "documentation-governance.mjs": {
  "suite": "core"
 },
 "effective-window.mjs": {
  "suite": "core"
 },
 "enrichment.mjs": {
  "suite": "core"
 },
 "enrichment-view-bounded.mjs": {
  "suite": "core",
  "note": "AIR-903. GET /api/enrichment/view overlays sealed programme members, published watchlist, current lids and verified movie TMDB holders of those lids; it does not dump discovered-films.json, composeWatchlistRead, or completed catalogFilms."
 },
 "letterboxd-claim-provenance-d1.mjs": {
  "suite": "core"
 },
 "letterboxd-view-double.mjs": {
  "suite": "core"
 },
 "reservation-guard-fixture.mjs": {
  "suite": "core"
 },
 "view-index-d1-input.mjs": {
  "suite": "core"
 },
 "view-index-fixture.mjs": {
  "suite": "core"
 },
 "film-metadata-fixture.mjs": {
  "suite": "core"
 },
 "watchlist-composition.mjs": {
  "suite": "core"
 },
 "watchlist-d1.mjs": {
  "suite": "core"
 },
 "watchlist-listing-evidence.mjs": {
  "suite": "core"
 },
 "watchlist-listing-operator.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-ack.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-coverage.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-handoff.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-intent.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-receipts.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-settle-bundle.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-settle-chunk.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-settle.mjs": {
  "suite": "core"
 },
 "watchlist-discovery-wake.mjs": {
  "suite": "core"
 },
 "watchlist-membership-0037-production.mjs": {
  "suite": "core"
 },
 "watchlist-membership.mjs": {
  "suite": "core"
 },
 "watchlist-routes.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-946. Core: route refusal, race and the populated Finds holder comparison. Scenario watchlist-cast-cohort: a 1,100-film list built by bounded publish and admission settlement, with mixed stored and canonical cast, Finds, row counts and rank-index VM steps. The nightly suite runs that measurement; core does not."
 },
 "watchlist-worker.mjs": {
  "suite": "core"
 },
 "epg-checkpoint-worker.mjs": {
  "suite": "core"
 },
 "epg-checkpoint-certificate.mjs": {
  "suite": "core"
 },
 "epg-checkpoint-d1.mjs": {
  "suite": "core"
 },
 "epg-channel-d1.mjs": {
  "suite": "core"
 },
 "epg-channel-policy.mjs": {
  "suite": "core"
 },
 "epg-channel-policy-dry-run.mjs": {
  "suite": "core"
 },
 "epg-checkpoint-production.mjs": {
  "suite": "core"
 },
 "watchlist-authority-production.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-control-production.mjs": {
  "suite": "core"
 },
 "migration-index-docs.mjs": {
  "suite": "core"
 },
 "migration-0036-lookup-indexes.mjs": {
  "suite": "core"
 },
 "d1-lookup-indexes-0036-production.mjs": {
  "suite": "core"
 },
 "migration-0040-retirement-movie-index.mjs": {
  "suite": "core"
 },
 "watchlist-bootstrap.mjs": {
  "suite": "core"
 },
 "watchlist-cutover.mjs": {
  "suite": "core"
 },
 "watchlist-root-fence.mjs": {
  "suite": "core"
 },
 "watchlist-mirror.mjs": {
  "suite": "core"
 },
 "letterboxd-qa-matrix.mjs": {
  "suite": "core"
 },
 "letterboxd-film-admission-race.mjs": {
  "suite": "core"
 },
 "migration-statements.mjs": {
  "suite": "core"
 },
 "epg-commit-durable-enqueue.mjs": {
  "suite": "core"
 },
 "epg-commit-interrupted-handoff.mjs": {
  "suite": "core"
 },
 "epg-commit-memory.mjs": {
  "suite": "core",
  "note": "The commit must fold a large ledger without holding it. That is a memory bound required for a safe deploy, not a latency target."
 },
 "epg-diagnostic-bindings-ready.mjs": {
  "suite": "core"
 },
 "epg-event-publication-d1.mjs": {
  "suite": "core"
 },
 "epg-event-publication.mjs": {
  "suite": "core"
 },
 "epg-extended-future.mjs": {
  "suite": "core"
 },
 "epg-mirror-reconciliation.mjs": {
  "suite": "core"
 },
 "epg-orchestration.mjs": {
  "suite": "core"
 },
 "epg-uncertain-writer-retirement.mjs": {
  "suite": "core"
 },
 "epg-workflow-rollover.mjs": {
  "suite": "core"
 },
 "epg-seal-retention.mjs": {
  "suite": "core",
  "note": "AIR-917: a WeakRef and forced-GC proof that dead mirrors, scan result and catalog are released before seal_stage."
 },
 "epg-path-a-feasibility.mjs": {
  "suite": "core",
  "note": "The tiny-scale replay must be exact and must refuse bad paths. heapUsed>0 only proves a sample was recorded."
 },
 "epg-path-a-workerd.mjs": {
  "suite": "core"
 },
 "epg-phase-markers.mjs": {
  "suite": "core"
 },
 "epg-priority-gate.mjs": {
  "suite": "core"
 },
 "epg-priority-pause.mjs": {
  "suite": "core"
 },
 "epg-producer-dry-run-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "epg-producer-dry-run.mjs": {
  "suite": "core"
 },
 "epg-producer-m2b-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "epg-producer-m2b-reader-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "epg-producer-m2b-reader.mjs": {
  "suite": "core"
 },
 "epg-producer-m2b-synthetic.mjs": {
  "suite": "core"
 },
 "epg-producer-m2b.mjs": {
  "suite": "core"
 },
 "epg-published-at.mjs": {
  "suite": "core"
 },
 "epg-r2-known-length.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "The plain-stream refusal, FixedLengthStream put and a 4-row ledger stay in core on real R2. The 34,102-active and 23,820-archived publish is nightly."
 },
 "epg-ratings-attempt.mjs": {
  "suite": "core"
 },
 "epg-run-certificate.mjs": {
  "suite": "core"
 },
 "epg-slot-uniqueness.mjs": {
  "suite": "core"
 },
 "epg-status-ledger-mode.mjs": {
  "suite": "core"
 },
 "epg-title-collision.mjs": {
  "suite": "core"
 },
 "epg-trace-boundaries.mjs": {
  "suite": "core"
 },
 "event-feed.mjs": {
  "suite": "core"
 },
 "event-film-titles.mjs": {
  "suite": "core"
 },
 "event-film-titles-lib.mjs": {
  "suite": "support",
  "note": "AIR-721 library: the D1 world, event fixtures and real Worker route of the event title presentation. Executing this file runs no check; event-film-titles.mjs and event-film-titles-ui.mjs import it."
 },
 "event-film-titles-ui-lib.mjs": {
  "suite": "support",
  "note": "AIR-721 library: the real browser renderer and toast code in a vm, fed with a response of the real Events route. Executing this file runs no check; discovery-title-source-events.mjs imports it."
 },
 "event-film-titles-ui.mjs": {
  "suite": "core"
 },
 "event-rating-zones-ui.mjs": {
  "suite": "core"
 },
 "event-reference-d1.mjs": {
  "suite": "core"
 },
 "event-publication-adapters.mjs": {
  "suite": "core"
 },
 "event-publication-monitor.mjs": {
  "suite": "core"
 },
 "event-publication-s1.mjs": {
  "suite": "core"
 },
 "event-publication-s2.mjs": {
  "suite": "core"
 },
 "event-publication-s3.mjs": {
  "suite": "core"
 },
 "event-publication-writer.mjs": {
  "suite": "core"
 },
 "events-pagination-ui.mjs": {
  "suite": "core"
 },
 "events-cursor-reset.mjs": {
  "suite": "core"
 },
 "events-retired-poster-reports.mjs": {
  "suite": "core"
 },
 "events-result-status.mjs": {
  "suite": "core"
 },
 "events-screen.mjs": {
  "suite": "core"
 },
 "events-toast.mjs": {
  "suite": "core"
 },
 "events-type-filter.mjs": {
  "suite": "core"
 },
 "evidence-json-paths.mjs": {
  "suite": "core"
 },
 "execution-filters.mjs": {
  "suite": "core"
 },
 "facet-picker-focus.mjs": {
  "suite": "core"
 },
 "facet-pickers.mjs": {
  "suite": "core"
 },
 "feature-flags.mjs": {
  "suite": "core"
 },
 "film-admission.mjs": {
  "suite": "core"
 },
 "film-admit-mcp.mjs": {
  "suite": "core",
  "note": "AIR-1326, ADR 0337. /mcp/site film_admit through the built Worker: owner only, no write on preview or confirm, refusals, per-item outcomes, provenance and receipt, untouched existing Films, continuation, lost reply, concurrent admission, expiry, closed marker, D1 bound."
 },
 "film-admission-many.mjs": {
  "suite": "core"
 },
 "film-admission-tmdb-first.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. Template plus private copies already exist; the limited D1 stand-in calls now use the persistent SQLite helper through an explicit limit tuple (33 s to 3 s). Every assertion is unchanged."
 },
 "film-admission-historical-reconcile.mjs": {
  "suite": "core"
 },
 "film-admission-unified.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain. One migration template is copied per case. The SQL assertions, races, fencing, lost reply and refusal cases stay in core."
 },
 "watchlist-admission-unified.mjs": {
  "suite": "core"
 },
 "film-availability.mjs": {
  "suite": "core"
 },
 "admin-canonical-search.mjs": {
  "suite": "core"
 },
 "admin-canonical-client.mjs": {
  "suite": "core"
 },
 "admin-canonical-overlay.mjs": {
  "suite": "core"
 },
 "admin-canonical-page.mjs": {
  "suite": "core"
 },
 "admin-canonical-actions.mjs": {
  "suite": "core"
 },
 "film-detail-route.mjs": {
  "suite": "core"
 },
 "film-page-sections.mjs": {
  "suite": "core"
 },
 "film-page-availability.mjs": {
  "suite": "core"
 },
 "film-detail-credits.mjs": {
  "suite": "core"
 },
 "film-detail-base-read.mjs": {
  "suite": "core"
 },
 "film-search-parity-roundtrips.mjs": {
  "suite": "core"
 },
 "film-search.mjs": {
  "suite": "core"
 },
 "film-search-s10-retirement.mjs": {
  "suite": "core",
  "note": "AIR-940 S10 inventory: leftover consumer constants, private folds, Admin dual path and document-based HTML status are gone; Finds, queue snapshot and EPG owner map stay."
 },
 "film-search-measure.mjs": {
  "suite": "core",
  "note": "The offline S5b measurement kit (emit/verify/summarize over read-only statements) on the sqlite stand-in. It asserts statement shapes, stop rules and summary arithmetic; it measures nothing on D1 and authorizes no production read."
 },
 "person-search-long-names.mjs": {
  "suite": "core",
  "note": "AIR-982 S4: names past the 120-character cut verified against the full name, the 20-distinct-word cap, and parity of the test builder double with the S1 builder."
 },
 "person-search-reader.mjs": {
  "suite": "core",
  "note": "AIR-982 S4: person-search/1 reader on the real migration chain with an in-test index; typed unavailable/ambiguous/stale states, cursors, bounded workload."
 },
 "person-search-index-seam.mjs": {
  "suite": "core",
  "note": "AIR-982 S4: the single physical-index seam: SELECT only, parameter counts and EXPLAIN plans (no term-table scan)."
 },
 "person-page-route.mjs": {
  "suite": "core",
  "note": "AIR-997: the public Person detail and filmography on the real migration chain, every answer through the frozen-shape validator; filters before LIMIT, cursors, typed domain failures, zero writes, no index."
 },
 "person-detail-route.mjs": {
  "suite": "core",
  "note": "AIR-982 S4: Person detail and paginated filmography with NO index installed; redirect/merge/split typed states, zero writes."
 },
 "admin-person-routes.mjs": {
  "suite": "core",
  "note": "AIR-982 S4: Admin Person routes via src/admin/read.js with the real modules: no snapshot, R2 or network traffic."
 },
 "admin-person-owner-page.mjs": {
  "suite": "core",
  "note": "AIR-982 S6a: the owner editor UI (preview, explicit confirm, applied, replayed, typed refusals, stale, digest mismatch) driven over the real Admin write route and writers."
 },
 "admin-person-owner-remove.mjs": {
  "suite": "core",
  "note": "AIR-1320: delete and edit of an owner Person name over the real command, writers, readers and search unit; a source name is never removed."
 },
 "admin-person-merge-route.mjs": {
  "suite": "core",
  "note": "AIR-982 S6b-2: owner merge and undo over the real Admin write route: lossless merge-undo fixture on the route path, gates, typed refusals, partial-failure progress and retry on the original digest."
 },
 "admin-person-merge-page.mjs": {
  "suite": "core",
  "note": "AIR-982 S6b-2: the merge and undo UI (card block, pick from search, ledger undo, preview, explicit confirm, typed refusals and blockers, retry of the same confirmation, escaping) over the real route."
 },
 "admin-person-merge-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "AIR-982 S6b-2: one-rule mutants of the merge and undo orchestration, the route additions and the card UI; each is killed by the route or page test."
 },
 "admin-person-owner-route.mjs": {
  "suite": "core",
  "note": "AIR-982 S6a: the owner preview/confirm commands over the real Admin write route: transport, scope gate, strict input, typed statuses, canonical-only, legacy snapshot POST retired."
 },
 "person-owner-preview.mjs": {
  "suite": "core",
  "note": "AIR-982 S6a: the owner command contract (no-write preview, digest-bound confirmation, idempotent replay, exact revision, modeled claims, unit bound, overlay disposition)."
 },
 "canonical-person-owner-merge.mjs": {
  "suite": "core",
  "note": "AIR-982 S6b-1: the owner merge and its exact undo over the real writers (decision shapes, owner-review revoke, id-restoring revert, no-write previews with the merge unit bound, lossless merge-and-undo, undo_not_exact refusal set, interleaved movers)."
 },
 "canonical-person-owner-merge-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant of the owner merge and undo modules is killed by the matching functional test. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "person-owner-preview-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant of the owner command module is killed by the matching functional test. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "admin-person-page.mjs": {
  "suite": "core",
  "note": "AIR-982 S5: the Admin Person UI (search/browse, typed states, Person card, filmography) driven over the real S4 routes and fixture DB; read-only, GET-only, no snapshot."
 },
 "admin-name-dead-end.mjs": {
  "suite": "core",
  "note": "AIR-1151: the dead-end People list of the built Worker over the real migration chain (who is listed, keyset walk, zero writes, no programme document, no statement scans a table)."
 },
 "admin-person-missing-names.mjs": {
  "suite": "core",
  "note": "AIR-1112: the «Нет имени по-русски» list of «Люди» (queue pages, Latin name, three films, one-press save, refused and unknown outcomes) over a stubbed fetch."
 },
 "admin-person-duplicates.mjs": {
  "suite": "core",
  "note": "AIR-1113, AIR-1119: the duplicate candidates of the built Worker (which pairs, zero writes), a merge and its undo through the real Admin client and write route, the block of «Люди», and «Это разные люди» with its take back (owner checks, one row, no identity fact)."
 },
 "person-duplicate-merge.mjs": {
  "suite": "core",
  "note": "AIR-1310: the hourly merge of People with one full name and one shared Film (off and paused read nothing, refusals stay manual, undo is never repeated, the writer proves it again, bounded and resumable), and the preview in «Возможные дубли»."
 },
 "person-duplicate-russian-name.mjs": {
  "suite": "core",
  "note": "AIR-1311: the Russian-name rule on the AI-name data shape, its refusals and the writer's own proof; one TMDB id on two People."
 },
 "person-duplicate-two-rules.mjs": {
  "suite": "core",
  "note": "AIR-1311: the two further merge rules on the owner's cases (a contained name in the name link; no Film beside the one namesake with Films in the hourly merge), their refusals, undo, the writer's own proof and the rerun."
 },
 "admin-person-bundle.mjs": {
  "suite": "core",
  "note": "AIR-982 S4: the same routes through the built Worker bundle; zero D1/R2/fetch effects."
 },
 "film-anticipation-catalog.mjs": {
  "suite": "core"
 },
 "film-search-availability.mjs": {
  "suite": "core"
 },
 "film-search-personal.mjs": {
  "suite": "core",
  "note": "AIR-1035. The watched and rating filters of film-search/1: predicate, complete traversal, refusal while Personal is not open, reads only."
 },
 "film-search-reader.mjs": {
  "suite": "core"
 },
 "film-search-serving-harness.mjs": {
  "suite": "core",
  "note": "AIR-934 Operation B offline invocation: statement buckets, stop before the next send, and EXPLAIN plans on the migration chain. It does not query production."
 },
 "film-search-r2-harness.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Classes, plan, run, caps, pacing and the catalog oracle stay in core. The full prove lifecycle child is nightly. No production or shadow D1 call."
 },
 "film-search-w2-adapter.mjs": {
  "suite": "core",
  "note": "The W2 shadow wiring (scripts/film-search-w2-adapter.mjs) against mocked D1 responses: one request per batch/statement, raw meta recorded, read-only production instance, no retries. Offline only; it executes nothing and authorizes no production call."
 },
 "film-search-w2-connection.mjs": {
  "suite": "core",
  "note": "Loopback observation of the sockets used by the W2 adapter for the reader's first sqlite_master select, including an unanswered connection that fails once. No Cloudflare and no production call."
 },
 "film-search-w2-smoke.mjs": {
  "suite": "core",
  "note": "Representative W2 setup/batch/readback smoke of the wiring over the sqlite D1 stand-in behind a fake provider transport. Offline only; fixture tables are a labelled subset, not the production schema."
 },
 "migration-0060-film-search-index.mjs": {
  "suite": "core"
 },
 "person-search-index-builder.mjs": {
  "suite": "core"
 },
 "person-search-index-inputs-golden.mjs": {
  "suite": "core",
  "note": "AIR-1034: golden digests of the stored Person search unit derived from fixture records through the writer's reads and the builder, pinned per builder version."
 },
 "person-search-index-inputs-golden-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant of a module feeding the Person search builder is reported by the golden guard."
 },
 "person-search-index-schema.mjs": {
  "suite": "core"
 },
 "person-search-index-unit-batch.mjs": {
  "suite": "core"
 },
 "person-search-index-writers.mjs": {
  "suite": "core"
 },
 "person-search-index-enrichment.mjs": {
  "suite": "core"
 },
 "person-search-index-writer-bytes.mjs": {
  "suite": "core"
 },
 "person-search-index-reconciler.mjs": {
  "suite": "core",
  "note": "AIR-982 S3: read-only Person search index reconciler/backfill planner on scratch SQLite with the staged schema: fresh backfill, resume, idempotent re-run, drift repair, retired sources, strays, gate, marker never opened, batch bounds."
 },
 "person-search-index-operator-pass.mjs": {
  "suite": "core",
  "note": "AIR-982, AIR-980: the same operator, sections 13 to 20: hard pins and lost passes, read faults, cost, the schema pin over the real migrations, the self-running pass, concurrent writers."
 },
 "person-display-name.mjs": {
  "suite": "core",
  "note": "AIR-1319, ADR 0334: migration 0126 and its triggers over the whole chain, inertness without the table, rows kept current by a real writer, reader fallback, backfill and comparison, the rules version golden."
 },
 "person-display-name-readers.mjs": {
  "suite": "core",
  "note": "AIR-1319, ADR 0334: every switched reader answers the same with the name table absent, filled and partly filled; the stored name is read only in canonical Person mode; unshown credits are not read."
 },
 "person-search-index-operator.mjs": {
  "suite": "core",
  "note": "AIR-982: the owner-only Person search index operator end to end on scratch SQLite: refusals, fenced batches, concurrent writer, partial failure and resume, parity pass, marker opening, reader answers."
 },
 "person-search-index-operator-mutation-b.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "person-search-index-operator-mutation-c.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "person-search-index-operator-mutation-lib.mjs": {
  "suite": "support",
  "note": "Library of runMutationPart. Executing this file runs no check. The three part files import it and run the mutant-kill checks in the non-functional suite."
 },
 "person-search-index-operator-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "person-search-writer-inventory.mjs": {
  "suite": "core"
 },
 "film-search-index-writer.mjs": {
  "suite": "core"
 },
 "film-search-index-unit.mjs": {
  "suite": "core"
 },
 "film-search-index-unit-budget.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Provider statement limits, the exact proof chunks and one owner page stay in core. The joint 480-alias, 1,000-redirect and 1,200-owner profile is nightly."
 },
 "film-search-index-localization-writers.mjs": {
  "suite": "core"
 },
 "film-search-index-merge-writer.mjs": {
  "suite": "core"
 },
 "film-search-index-admission-writers.mjs": {
  "suite": "core"
 },
 "film-search-index-owner-writer.mjs": {
  "suite": "core"
 },
 "film-title-any-film.mjs": {
  "suite": "core"
 },
 "film-search-index-schema-states.mjs": {
  "suite": "core"
 },
 "film-search-index-skip.mjs": {
  "suite": "core"
 },
 "film-search-writer-inventory.mjs": {
  "suite": "core"
 },
 "film-russian-first-census.mjs": {
  "suite": "core"
 },
 "film-russian-first-integration.mjs": {
  "suite": "core"
 },
 "migration-0064-film-predictions.mjs": {
  "suite": "core"
 },
 "film-card-actions.mjs": {
  "suite": "core"
 },
 "film-compare.mjs": {
  "suite": "core"
 },
 "film-discovery-order.mjs": {
  "suite": "core"
 },
 "film-discovery-order-candidate.mjs": {
  "suite": "core"
 },
 "film-discovery-order-reader.mjs": {
  "suite": "core"
 },
 "film-discovery-order-reader-lib.mjs": {
  "suite": "support",
  "note": "AIR-942 library: the real-schema fixture, the independent ordering oracle and the fault binding. Executing this file runs no check; film-discovery-order-reader.mjs and film-discovery-order-reader-scale.mjs import it."
 },
 "film-discovery-order-reader-scale.mjs": {
  "suite": "non-functional",
  "kind": "performance",
  "note": "AIR-942: VM steps of the statements the reader emits at 2,000 and 8,000 films, deep tie, zero, older, same-then-older and terminal pages. Functional paging, exact error codes and the plan of every emitted statement stay in core (film-discovery-order-reader.mjs)."
 },
 "film-history.mjs": {
  "suite": "core"
 },
 "film-history-route-audit.mjs": {
  "suite": "core"
 },
 "film-page.mjs": {
  "suite": "core"
 },
 "film-permalink.mjs": {
  "suite": "core"
 },
 "film-link-producers.mjs": {
  "suite": "core"
 },
 "film-person-0019-preflight-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "film-person-0019-preflight.mjs": {
  "suite": "core"
 },
 "film-person-0020-preflight-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "film-person-0020-preflight.mjs": {
  "suite": "core"
 },
 "film-person-authority.mjs": {
  "suite": "core"
 },
 "film-dimension-parity.mjs": {
  "suite": "core"
 },
 "film-dimension-retirement.mjs": {
  "suite": "core"
 },
 "film-localization-projection-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "film-localization-projection.mjs": {
  "suite": "core"
 },
 "film-localization-reconciler.mjs": {
  "suite": "core"
 },
 "film-localization-reconciler-index.mjs": {
  "suite": "core"
 },
 "film-person-gate-reuse.mjs": {
  "suite": "core"
 },
 "film-person-backfill.mjs": {
  "suite": "core"
 },
 "film-person-credit-rank-candidate.mjs": {
  "suite": "core"
 },
 "film-person-credit-rank-profile.mjs": {
  "suite": "non-functional",
  "kind": "performance",
  "note": "SQLite VM-step profile of CREATE INDEX on 5000 credits and a dense 20000-row selection. Not a production row count and not a core delivery check."
 },
 "film-person-diagnostics.mjs": {
  "suite": "core"
 },
 "film-person-e6-measure-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test, or that a neutral edit is not. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "film-person-e6-measure.mjs": {
  "suite": "core",
  "note": "Percentile arithmetic and stop rules of the measurement kit are functional. This file does not assert a runner latency."
 },
 "film-person-localize.mjs": {
  "suite": "core"
 },
 "film-person-reader.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "The lifecycle contract stays in core, with a two-film last-catalog hot check. The 2,500-film setup, read and 8s bound are scenario film-person-reader-completed-slots-index."
 },
 "film-person.mjs": {
  "suite": "core"
 },
 "film-prediction-film-state.mjs": {
  "suite": "core"
 },
 "film-prediction-film-state-callers.mjs": {
  "suite": "core"
 },
 "film-prediction-read-facade.mjs": {
  "suite": "core"
 },
 "film-prediction-import.mjs": {
  "suite": "core"
 },
 "film-prediction-reconciler.mjs": {
  "suite": "core"
 },
 "film-prediction-model-view.mjs": {
  "suite": "core"
 },
 "film-prediction-repository.mjs": {
  "suite": "core"
 },
 "film-prediction-start-setwise-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-start-failure-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-turned-away-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-storm-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-executor-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-delivery-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-held-recovery-lib.mjs": {
  "suite": "core"
 },
 "legacy-record-writers-fixture.mjs": {
  "suite": "support",
  "note": "AIR-892 library: the retired per-film record writers, kept for seeding reader tests. Not a test."
 },
 "legacy-prediction-runner-retired.mjs": {
  "suite": "core"
 },
 "prediction-run-list.mjs": {
  "suite": "core"
 },
 "film-prediction-submit-contract-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-submit-cost-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-task-ownership-lib.mjs": {
   "suite": "core"
  },
 "film-prediction-recovery-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-runtime-e2e-lib.mjs": {
  "suite": "core"
 },
 "prediction-runner-api-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-runtime-consumers-lib.mjs": {
  "suite": "core"
 },
 "film-prediction-runtime.mjs": {
  "suite": "core",
  "note": "AIR-892 (ADR 0245): host of the film.id runtime suite on a fenced and flipped world of the real schema: the serving marker of migration 0109 and every film-prediction runtime library entry point. Offline."
 },
 "taste-profile-preview-lib.mjs": {
  "suite": "core"
 },
 "taste-profile-store-switch.mjs": {
  "suite": "core"
 },
 "film-prediction-retry-budget.mjs": {
  "suite": "core"
 },
 "film-prediction-runner.mjs": {
  "suite": "core"
 },
 "film-prediction-runner-providers.mjs": {
  "suite": "core"
 },
 "film-prediction-selection.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Ranking, eligibility, keyset and the long-rejection semantics stay in core. The 2,000/8,000 VM-step scale, the 6,000-Film research prefix and the catalog-scale fills run nightly."
 },
 "film-prediction-selection-lib.mjs": {
  "suite": "support",
  "note": "Shared real-schema world and P0 harness adapter of the P5 selection planner (film-prediction-selection.mjs, -oracle.mjs, -predicate.mjs). Executing this file runs no check."
 },
 "film-prediction-selection-oracle.mjs": {
  "suite": "core"
 },
 "film-prediction-selection-predicate.mjs": {
  "suite": "non-functional",
  "kind": "rehearsal",
  "note": "The 3,000-Film no-false-negative sweep, one real database per Film. Core keeps a twelve-Film sample of the same predicate in film-prediction-selection.mjs."
 },
 "film-prediction-x1-admission-read.mjs": {
  "suite": "core"
 },
 "film-prediction-admission-facts-inventory.mjs": {
  "suite": "core"
 },
 "film-prediction-admission-policy-parity.mjs": {
  "suite": "core"
 },
 "film-prediction-admission-provider.mjs": {
  "suite": "core"
 },
 "film-prediction-availability-provider.mjs": {
  "suite": "core"
 },
 "film-prediction-work-providers.mjs": {
  "suite": "core"
 },
 "film-prediction-bounded-admission-order.mjs": {
  "suite": "core"
 },
 "film-prediction-bounded-admission-order-scale.mjs": {
  "suite": "non-functional",
  "kind": "performance",
  "note": "AIR-896: VM steps of every generated no-start admission-walk continuation statement of a full traversal on the real v78 schema at 2,000 and 8,000 films (two seeks: flat). Functional order, plans, read-only and typed failures stay in core (film-prediction-bounded-admission-order.mjs)."
 },
 "film-prediction-x1-ordered-provider.mjs": {
  "suite": "core"
 },
 "film-prediction-census-slices.mjs": {
  "suite": "core"
 },
 "film-prediction-selection-rows-read.mjs": {
  "suite": "core"
 },
 "film-prediction-x1-ordered-provider-scale.mjs": {
  "suite": "non-functional",
  "kind": "performance",
  "note": "AIR-896: VM steps at 2,000 and 8,000 films of the owner two-seek (flat) against the P5 provider-shaped disjunction (grows with the equal-key and zero classes) on the real v78 index. Functional order, read-only and typed unavailable stay in core (film-prediction-x1-ordered-provider.mjs)."
 },
 "film-prediction-footer-facts.mjs": {
  "suite": "core"
 },
 "film-prediction-population-moods.mjs": {
  "suite": "core"
 },
 "film-prediction-computed-diagnostics.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-948 audit: two films prove the limb read does not GET the 2 MB object. The 400-film setup and the host heap delta are nightly."
 },
 "film-prediction-consumer-composition.mjs": {
  "suite": "core"
 },
 "film-prediction-view-facts.mjs": {
  "suite": "core"
 },
 "film-retention.mjs": {
  "suite": "core"
 },
 "film-route.mjs": {
  "suite": "core"
 },
 "film-show-layout.mjs": {
  "suite": "core"
 },
 "film-sync-state.mjs": {
  "suite": "core"
 },
 "film-timeline.mjs": {
  "suite": "core"
 },
 "film-title-review.mjs": {
  "suite": "core"
 },
 "filter-preset-ui.mjs": {
  "suite": "core"
 },
 "filter-presets-d1.mjs": {
  "suite": "core"
 },
 "filter-presets.mjs": {
  "suite": "core"
 },
 "filters-window.mjs": {
  "suite": "fixture",
  "note": "Historical integration fixture, intentionally absent from the public suite."
 },
 "finds-availability.mjs": {
  "suite": "core"
 },
 "finds-title-exclusion.mjs": {
  "suite": "core"
 },
 "finds-card-hit-area.mjs": {
  "suite": "core"
 },
 "watched-writes-removed.mjs": {
  "suite": "core"
 },
 "finds.mjs": {
  "suite": "core"
 },
 "fingerprint-compatibility-spec.mjs": {
  "suite": "core"
 },
 "fingerprint-compatibility.mjs": {
  "suite": "core"
 },
 "fingerprint-evidence.mjs": {
  "suite": "core"
 },
 "fingerprint-readers.mjs": {
  "suite": "core"
 },
 "fingerprint-source-derivation.mjs": {
  "suite": "core"
 },
 "footer-background-pause.mjs": {
  "suite": "core"
 },
 "footer-canonical-producer.mjs": {
  "suite": "core"
 },
 "footer-coverage-movie-key.mjs": {
  "suite": "core"
 },
 "footer-collection.mjs": {
  "suite": "core"
 },
 "monitor-reread-unreadable.mjs": {
  "suite": "core"
 },
 "log-storage-cause-class.mjs": {
  "suite": "core"
 },
 "footer-keep-known.mjs": {
  "suite": "core"
 },
 "footer-memory.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-519. Equivalence of the indexed D1 identity claims, the copy-free coverage and the projected footer blocks, and the degraded malformed record stay in core. The production-sized heap and CPU reproduction is scenario footer-memory-production-size; the owner Limb pair under a heap cap is scenario owner-limbo-memory-production-size."
 },
 "footer-resilience.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Status, degraded names and unknown values stay in core. The measured 3s waits are scenarios footer-resilience-silent-source and footer-resilience-hung-freshness. A real hang still hits the per-file timeout."
 },
 "footer-status-overlay.mjs": {
  "suite": "core"
 },
 "get-side-effects.mjs": {
  "suite": "core"
 },
 "get-write-audit-harness.mjs": {
  "suite": "core"
 },
 "get-write-audit-lib.mjs": {
  "suite": "core"
 },
 "get-write-audit.mjs": {
  "suite": "core"
 },
 "get-write-baseline.mjs": {
  "suite": "core"
 },
 "heavy-read-turns.mjs": {
  "suite": "core"
 },
 "identity-evidence.mjs": {
  "suite": "core"
 },
 "identity-evidence-state.mjs": {
  "suite": "core"
 },
 "identity-evidence-refusal.mjs": {
  "suite": "core"
 },
 "identity-evidence-fence-paths.mjs": {
  "suite": "core"
 },
 "identity-evidence-commit-fence.mjs": {
  "suite": "core"
 },
 "identity-evidence-claim-bridge.mjs": {
  "suite": "core"
 },
 "identity-evidence-import.mjs": {
  "suite": "core"
 },
 "identity-evidence-import-requires.mjs": {
  "suite": "core"
 },
 "identity-evidence-claim-history.mjs": {
  "suite": "core"
 },
 "identity-evidence-fence-0056-production.mjs": {
  "suite": "core"
 },
 "identity-evidence-writer-production.mjs": {
  "suite": "core"
 },
 "identity-evidence-writer.mjs": {
  "suite": "core"
 },
 "identity-evidence-discovery-decision.mjs": {
  "suite": "core"
 },
 "identity-evidence-family-a.mjs": {
  "suite": "core"
 },
 "identity-evidence-family-a-import-runner.mjs": {
  "suite": "core"
 },
 "identity-evidence-family-a-dry-run.mjs": {
  "suite": "core"
 },
 "identity-evidence-family-b.mjs": {
  "suite": "core"
 },
 "identity-evidence-family-b-dry-run.mjs": {
  "suite": "core"
 },
 "identity-evidence-family-b-import-runner.mjs": {
  "suite": "core",
  "note": "AIR-948 CI-3: retain in core. The lease case slows the staged readback only after the claim and only until 3 s in total, longer than the 1000 ms lease; the real database clock and every assertion are unchanged (31 s to 11 s)."
 },
 "identity-work-archive-evidence.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Evidence completeness, the budget stop at 11,096 entries, cursor and the encoded byte boundary stay in core. The 15,000-row noise and the repeated 2 MiB continuation run nightly."
 },
 "identity-work-route-budget.mjs": {
  "suite": "core"
 },
 "identity-work-route-queries.mjs": {
  "suite": "core"
 },
 "identity-work-inventory.mjs": {
  "suite": "core"
 },
 "internal-continuation.mjs": {
  "suite": "core"
 },
 "interrupted-continuation.mjs": {
  "suite": "core"
 },
 "interrupted-recovery.mjs": {
  "suite": "core"
 },
 "json-array-stream-parity.mjs": {
  "suite": "core"
 },
 "json-schema-lite.mjs": {
  "suite": "core"
 },
 "last-chance.mjs": {
  "suite": "core"
 },
 "letterboxd-archive-zip.mjs": {
  "suite": "core"
 },
 "letterboxd-baseline-stage-a-readback.mjs": {
  "suite": "core"
 },
 "letterboxd-baseline-chunks.mjs": {
  "suite": "core"
 },
 "letterboxd-baseline-import.mjs": {
  "suite": "core"
 },
 "letterboxd-diary.mjs": {
  "suite": "core"
 },
 "letterboxd-diary-feed.mjs": {
  "suite": "core"
 },
 "letterboxd-facts.mjs": {
  "suite": "core"
 },
 "letterboxd-feed-fixture.mjs": {
  "suite": "core"
 },
 "letterboxd-identity-resolve.mjs": {
  "suite": "core"
 },
 "letterboxd-import-registry.mjs": {
  "suite": "core"
 },
 "letterboxd-inferred.mjs": {
  "suite": "core"
 },
 "letterboxd-diary-identity-d1.mjs": {
  "suite": "core"
 },
 "letterboxd-diary-identity-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Every assertion is that a one-rule mutant is killed by the matching functional test. That measures how effective the tests are. It is not a check of production behaviour."
 },
 "letterboxd-diary-identity.mjs": {
  "suite": "core"
 },
 "letterboxd-diary-admission.mjs": {
  "suite": "core"
 },
 "letterboxd-diary-unified-wiring.mjs": {
  "suite": "core"
 },
 "prediction-aux-export-convert.mjs": {
  "suite": "core"
 },
 "prediction-aux-d1.mjs": {
  "suite": "core"
 },
 "prediction-aux-import.mjs": {
  "suite": "core"
 },
 "prediction-aux-retirement.mjs": {
  "suite": "core"
 },
 "r2-fake-bucket-lib.mjs": {
  "suite": "support",
  "note": "Fake S3-compatible R2 bucket over loopback HTTP (paged listing, conditional HEAD and GET, signature check, write refusal) shared by tests/r2-snapshot-export.mjs, tests/r2-snapshot-export-scoped.mjs and tests/prediction-aux-export-convert.mjs. Executing this file runs no check."
 },
 "ratings-diary-admission-d1.mjs": {
  "suite": "core"
 },
 "ratings-diary-identity.mjs": {
  "suite": "core"
 },
 "letterboxd-rated-admission.mjs": {
  "suite": "core"
 },
 "letterboxd-reconcile.mjs": {
  "suite": "core"
 },
 "letterboxd-slug-alias.mjs": {
  "suite": "core"
 },
 "letterboxd-tmdb-rebase.mjs": {
  "suite": "core"
 },
 "letterboxd-tmdb-search.mjs": {
  "suite": "core"
 },
 "lifecycle-diagnostics.mjs": {
  "suite": "core"
 },
 "lifecycle-parity.mjs": {
  "suite": "core"
 },
 "ledger-mode-fixture.mjs": {
  "suite": "support",
  "note": "Helper that marks an offline env as isolated so full/frozen ledger modes can be exercised without the retired production binding."
 },
 "limbo-inventory.mjs": {
  "suite": "core"
 },
 "screen-reads.mjs": {
  "suite": "core",
  "note": "AIR-1321: the programme, view and Finds requests of every screen on open, focus and client-side or Back/Forward transitions, and the badge."
 },
 "live-refresh.mjs": {
  "suite": "core"
 },
 "local-api.mjs": {
  "suite": "core"
 },
 "local-d1.mjs": {
  "suite": "core"
 },
 "local-dev-smoke.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "One real Wrangler boot and the fixture endpoint smoke stay in core. The second start, the older migration chain and --refresh run nightly."
 },
 "local-standins.mjs": {
  "suite": "core"
 },
 "local-fixtures.mjs": {
  "suite": "core"
 },
 "local-store.mjs": {
  "suite": "core"
 },
 "local-timeshift.mjs": {
  "suite": "core"
 },
 "localization-russian-first.mjs": {
  "suite": "core"
 },
 "localization-sources.mjs": {
  "suite": "core"
 },
 "match-hint.mjs": {
  "suite": "core"
 },
 "mcp-admin-actions.mjs": {
  "suite": "core"
 },
 "mcp-anticipated.mjs": {
  "suite": "core",
  "note": "AIR-1124: the «Особо жду» read and bell action of /mcp/site through the built Worker: Event, replay, stale and expired confirmations, unavailable is never empty."
 },
 "mcp-admin-subjects.mjs": {
  "suite": "core"
 },
 "mcp-admin-taste-profile.mjs": {
  "suite": "core",
  "note": "AIR-1126: taste-profile publication over admin_preview / admin_execute through the built Worker: dry run writes nothing, version conflict, lost reply and concurrent runs publish once."
 },
 "mcp-admin-settings-actions.mjs": {
  "suite": "core",
  "note": "AIR-1091: the channel, Catalog Enrichment, identity-work and lid re-check actions of /mcp/site through the built Worker: browser parity, stale, expired and unauthorised calls change nothing."
 },
 "mcp-admin-reads.mjs": {
  "suite": "core"
 },
 "mcp-ops-tools.mjs": {
  "suite": "core"
 },
 "mcp-publications.mjs": {
  "suite": "core"
 },
 "mcp-site-programme.mjs": {
  "suite": "core",
  "note": "AIR-1087 (ADR 0293). programme_search, watchlist_get, finds_search, events_search on /mcp/site through the built Worker: Madrid evening across DST, paging, negative cases, database unchanged."
 },
 "mcp-site-analytics-airings.mjs": {
  "suite": "core",
  "note": "AIR-1131: airings dataset of analytics_query through the built Worker: bounded date window, airing history with the current run, repeats, Finds, channels without films, index seeks, no write."
 },
 "mcp-site-analytics-taste.mjs": {
  "suite": "core",
  "note": "AIR-1129: films and viewings datasets of analytics_query through the built Worker: taste groupings, unknown apart from zero, canonical Person fence after name hydration, no write."
 },
"mcp-site-analytics-watchlist.mjs": {
  "suite": "core",
  "note": "AIR-1130: watchlist and watchlist_adds datasets of analytics_query through the built Worker: add dates and time to watch from Events, predictions, anticipated, airing history and its absence (unknown, never zero), no write."
 },
 "mcp-site-analytics.mjs": {
  "suite": "core",
  "note": "AIR-1127: analytics_query of /mcp/site through the built Worker: prediction outcomes before the Madrid day, exclusions, unknown apart from zero, accuracy parity, closed contract, no write."
 },
 "mcp-site-films.mjs": {
  "suite": "core",
  "note": "AIR-1086: the Film, Person and taste tools of /mcp/site through the built Worker: parity with the site reads, the unwatched 4+ scenario, typed refusals, no write."
 },
 "mcp-site-status.mjs": {
  "suite": "core"
 },
 "mcp-tool-call-log.mjs": {
  "suite": "core"
 },
 "mcp-tools.mjs": {
  "suite": "core"
 },
 "mcp.mjs": {
  "suite": "core"
 },
 "memory-bucket.mjs": {
  "suite": "core"
 },
 "metadata-sync-retirement.mjs": {
  "suite": "core"
 },
 "migration-export-route-absent.mjs": {
  "suite": "core"
 },
 "migration-export.mjs": {
  "suite": "core"
 },
 "migration-import.mjs": {
  "suite": "core"
 },
 "migration-pattern-limit.mjs": {
  "suite": "core"
 },
 "cohort-fanout.mjs": {
  "suite": "core"
 },
 "cohort-memory-harness-validation.mjs": {
  "suite": "core"
 },
 "programme-load-failure-client.mjs": {
  "suite": "core"
 },
 "programme-load-failure-routes.mjs": {
  "suite": "core"
 },
 "storage-fault-classifier.mjs": {
  "suite": "core"
 },
 "monitor-policy.mjs": {
  "suite": "core"
 },
 "discovery-queue-state.mjs": {
  "suite": "core"
 },
 "monitor-message.mjs": {
  "suite": "core"
 },
 "monitor-canonical-producer.mjs": {
  "suite": "core"
 },
 "monitor-letterboxd-authority.mjs": {
  "suite": "core"
 },
 "monitor-runtime.mjs": {
  "suite": "core"
 },
 "monitor-telegram.mjs": {
  "suite": "core"
 },
 "monitor-d1.mjs": {
  "suite": "support",
  "note": "AIR-1017 library: the Monitor D1 tables of the real migration chain on the sqlite D1 stand-in, and the document view of the rows that the Monitor tests read. Executing this file runs no check."
 },
 "monitor-d1-runtime.mjs": {
  "suite": "core"
 },
 "mood-vocabulary.mjs": {
  "suite": "core"
 },
 "names.mjs": {
  "suite": "fixture",
  "note": "Historical integration fixture, intentionally absent from the public suite."
 },
 "nonfilm-screening.mjs": {
  "suite": "core"
 },
 "orphaned-continuation.mjs": {
  "suite": "core"
 },
 "owner-review-d1.mjs": {
  "suite": "core"
 },
 "period-counters.mjs": {
  "suite": "core"
 },
 "period-filter.mjs": {
  "suite": "core"
 },
 "persist-watchlist-tail.mjs": {
  "suite": "core"
 },
 "person-dictionary-retirement.mjs": {
  "suite": "core"
 },
 "person-identity-projection.mjs": {
  "suite": "core"
 },
 "person-name-review.mjs": {
  "suite": "core"
 },
 "personal-consumers-client.mjs": {
  "suite": "core"
 },
 "personal-filters.mjs": {
  "suite": "core"
 },
 "prediction-ab-report.mjs": {
  "suite": "core"
 },
 "prediction-assessment.mjs": {
  "suite": "core"
 },
 "prediction-orphan-start-signal.mjs": {
  "suite": "core"
 },
 "monitor-predictions-footer-verdict.mjs": {
  "suite": "core"
 },
 "prediction-task-id-lib.mjs": {
  "suite": "core"
 },
 "prediction-compatibility.mjs": {
  "suite": "core"
 },
 "prediction-confidence.mjs": {
  "suite": "core"
 },
 "prediction-d1-flow-lib.mjs": {
  "suite": "core"
 },
 "prediction-diagnostics.mjs": {
  "suite": "core"
 },
 "prediction-diagnostics-identity-integration.mjs": {
  "suite": "core"
 },
 "prediction-pending-queue-only.mjs": {
  "suite": "core"
 },
 "prediction-domain-production.mjs": {
  "suite": "core"
 },
 "prediction-domain.mjs": {
  "suite": "core"
 },
 "prediction-materialization.mjs": {
  "suite": "core"
 },
 "prediction-p0-harness.mjs": {
  "suite": "core",
  "note": "AIR-810 offline fixtures and regression harness self-test: determinism, matrix against ADR 0245 section 15, undelivered capabilities and thrown adapters. Oracle mutants are prediction-p0-harness-mutation.mjs."
 },
 "prediction-p0-harness-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Each oracle mutant breaks one harness rule and must fail the matching case. The functional harness contract stays in prediction-p0-harness.mjs."
 },
 "prediction-mirrors-retired.mjs": {
  "suite": "core"
 },
 "prediction-model-input.mjs": {
  "suite": "core",
  "note": "AIR-833 canonical model-input adapter and material basis on the real schema: field mapping, states, basis comparison, statement set and query plans. Counts and plans only, no wall-clock bound."
 },
 "prediction-credits-record-basis.mjs": {
  "suite": "core",
  "note": "AIR-764 G8 record-backed credits basis across merge, split and rollback on the real schema, and the P5 prefilter predicates for both basis owners. Offline, scratch sqlite."
 },
 "prediction-credits-equivalence.mjs": {
  "suite": "core",
  "note": "AIR-764 G8 read-only equivalence of a stored v1 credits basis against canonical effective credits on the real schema: regrouping versus real change, unproven cases, interleavings and rollback. Offline, scratch sqlite."
 },
 "prediction-g8-mode-aware-wiring.mjs": {
  "suite": "core",
  "note": "AIR-764 G8 mode-aware proof wired into P3, P5 both owners, P6 start/submit and P10 observed baseline: actual legacy, canonical and rollback reads, P5 select ending for an unproven stored witness or unproven current credits, bundled regression. Offline, scratch sqlite."
 },
 "prediction-model-input-mutation.mjs": {
  "suite": "non-functional",
  "kind": "mutation",
  "note": "Three wrong model-input adapters must each fail a P0 case. The passing adapter stays in prediction-model-input.mjs."
 },
 "prediction-baseline-operator.mjs": {
  "suite": "core",
  "note": "AIR-890 (ADR 0245 P10): the observed-baseline operator on the real schema: SELECT-only dry run, digest-bound idempotent compare-and-set apply, proven staleness not hidden. Offline, scratch sqlite."
 },
 "prediction-p0-existing-facts.mjs": {
  "suite": "core",
  "note": "AIR-810 pins the current contract of main (work key, queue functions, Hot order, held-drain read counts). Counts only, no heap or wall-clock bound."
 },
 "prediction-migration-control.mjs": {
  "suite": "core",
  "note": "AIR-834 rework (ADR 0245 P18): the dormant consumer of the explicit journal and closure contracts, proven against a contract fixture; bounds are asserted as relations, no wall-clock or ceiling."
 },
 "prediction-shadow-ack-candidate.mjs": {
  "suite": "core",
  "note": "AIR-924 (ADR 0245 P8/G2 numbered-package preparation): the generator of the numbered shadow acknowledgement candidate is deterministic, pinned and verbatim; the predecessor guard and monotonic bump mechanics are proven on the real v73 chain with a parameterized number (not the final v74 to v75 chain, which needs the actual 0074). No wall-clock or ceiling."
 },
 "prediction-shadow-backfill.mjs": {
  "suite": "core",
  "note": "AIR-888 (ADR 0245 P8 offline preparation): the dormant shadow backfill operator protocol (pinned snapshot token, owner envelopes, complete-group journal consumption with a persisted ack) on the real 0064/0068 schema; AIR-924 adds the staged unnumbered ack carrier (populated-predecessor preservation, bypass triggers, applied-vector cost measured as VM-step relations, three-stream resume). Counts are asserted as relations, no wall-clock or ceiling."
 },
 "prediction-shadow-schema-candidate.mjs": {
  "suite": "core",
  "note": "AIR-926 numbered package 0084-0086: generated from the staged P8 carriers (predecessor guard, verbatim carrier, monotonic bump). Assignment is not an apply GO. Proves apply order, row preservation, alias refusal and a second apply refused."
 },
 "prediction-p18-s2-journal-writers.mjs": {
  "suite": "core",
  "note": "AIR-864 (ADR 0245 P18 S2): the inert journal producer in every real legacy writer (main/aux/recovery) on the real 0068 schema — inactive inertness, atomic guard/head/events, replay classification, rollback and fence refusal, exact coverage, source audit. No wall-clock or ceiling."
 },
 "prediction-overlay-index.mjs": {
  "suite": "core",
  "note": "The production-shaped overlay asserts query counts and field parity. Wall time is only logged."
 },
 "prediction-queue-writers-retired.mjs": {
  "suite": "core"
 },
 "prediction-scoring-ab-harness.mjs": {
  "suite": "core"
 },
 "prediction-scoring-candidate-v2.mjs": {
  "suite": "core"
 },
 "prediction-scoring-candidate.mjs": {
  "suite": "core"
 },
 "prediction-recovery-intent.mjs": {
  "suite": "core"
 },
 "prediction-footer-health.mjs": {
  "suite": "core"
 },
 "prediction-step-timing.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "The logical-clock timer contract stays in core. Real hrtime overhead is scenario prediction-step-timing-overhead."
 },
 "prediction-versions.mjs": {
  "suite": "core"
 },
 "profile-compatibility-spec.mjs": {
  "suite": "core"
 },
 "profile-publisher.mjs": {
  "suite": "core"
 },
 "programme-catalog-d1-route.mjs": {
  "suite": "core"
 },
 "programme-catalog-presentation.mjs": {
  "suite": "core"
 },
 "programme-catalog-route.mjs": {
  "suite": "core"
 },
 "programme-catalog-ui.mjs": {
  "suite": "core"
 },
 "programme-display-window.mjs": {
  "suite": "core"
 },
 "producer-outcome-0038-production.mjs": {
  "suite": "core"
 },
 "programme-freshness.mjs": {
  "suite": "core"
 },
 "programme-policy-projection.mjs": {
  "suite": "core"
 },
 "projector-view-parity.mjs": {
  "suite": "core"
 },
 "projector-window-r2-instrumented.mjs": {
  "suite": "core"
 },
 "projector-window-r2-inventory.mjs": {
  "suite": "core"
 },
 "projector-window-r2-writes.mjs": {
  "suite": "core"
 },
 "published-epg-completed.mjs": {
  "suite": "core"
 },
 "published-epg-finds-page.mjs": {
  "suite": "core",
  "note": "AIR-903. Finds GET page SQL: published_epg_show window index, prediction floor, LIMIT 16, EXPLAIN SEARCH ratings_view PK. Identity SEARCH of those ids only. Plan shape, not wall-clock."
 },
 "published-epg-production.mjs": {
  "suite": "core"
 },
 "published-epg-stage-live-claim.mjs": {
  "suite": "core",
  "note": "AIR-946 O4c. The unnumbered partial index preserves stage rows and the schema version, refuses a second apply and a missing table, and the 0080-shaped envelope on a throwaway copy refuses a wrong predecessor and a duplicate. The publication window is unchanged. No VM-step gate."
 },
 "published-epg.mjs": {
  "suite": "core"
 },
 "r2-snapshot-export.mjs": {
  "suite": "core"
 },
 "r2-snapshot-export-scoped.mjs": {
  "suite": "core"
 },
 "rating-history.mjs": {
  "suite": "core"
 },
 "ratings-api.mjs": {
  "suite": "core"
 },
 "ratings-cursor-merge.mjs": {
  "suite": "core"
 },
 "ratings-d1.mjs": {
  "suite": "core"
 },
 "ratings-epg.mjs": {
  "suite": "core"
 },
 "ratings-event-details.mjs": {
  "suite": "core"
 },
 "ratings-event.mjs": {
  "suite": "core"
 },
 "ratings-film-labels.mjs": {
  "suite": "core"
 },
 "ratings-harness.mjs": {
  "suite": "core"
 },
 "ratings-legacy-link.mjs": {
  "suite": "core"
 },
 "ratings-storage-schema.mjs": {
  "suite": "core"
 },
 "ratings-orchestration.mjs": {
  "suite": "core"
 },
 "letterboxd-sync.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-tick.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-watchlist.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-repository.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-effects.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-bundle.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-bundle-open-authority.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-ratings.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-monitor.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-admission.mjs": {
  "suite": "core"
 },
 "letterboxd-watchlist-unified-wiring.mjs": {
  "suite": "core"
 },
 "letterboxd-sync-fence.mjs": {
  "suite": "core"
 },
 "ratings-queue-v2.mjs": {
  "suite": "core"
 },
 "ratings-refresh.mjs": {
  "suite": "core"
 },
 "ratings-run.mjs": {
  "suite": "core"
 },
 "ratings.mjs": {
  "suite": "core"
 },
 "receipt-operation-key.mjs": {
  "suite": "core",
  "note": "AIR-948 audit: retain. The key contract includes the absence of a wall clock, network and R2. No measurement to move."
 },
 "removal-rating-lookup.mjs": {
  "suite": "core"
 },
 "removal-ratings.mjs": {
  "suite": "core"
 },
 "epg-description-identity.mjs": {
  "suite": "core"
 },
 "resolution-acceptance.mjs": {
  "suite": "core"
 },
 "return-home.mjs": {
  "suite": "core"
 },
 "run-tests-runner.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "Partition, timeout, exit, cleanup and the one-byte-past capture report stay in core. The chunking sweep, the 7 MB report and the eight-file concurrency run are nightly."
 },
 "scheduled-task-timing.mjs": {
  "suite": "core"
 },
 "schema-preflight.mjs": {
  "suite": "core"
 },
 "scored-discovery.mjs": {
  "suite": "core"
 },
 "scored-resolution.mjs": {
  "suite": "core"
 },
 "series-nonfilm-screening.mjs": {
  "suite": "core"
 },
 "serial-episode-screening.mjs": {
  "suite": "core"
 },
 "search-scopes-ui.mjs": {
  "suite": "core"
 },
 "shortlist.mjs": {
  "suite": "core"
 },
 "show-replacement.mjs": {
  "suite": "core"
 },
 "similar-films.mjs": {
  "suite": "core"
 },
 "slot-duration-classes.mjs": {
  "suite": "core"
 },
 "snapshot.mjs": {
  "suite": "core"
 },
 "sort-default.mjs": {
  "suite": "core"
 },
 "sources.mjs": {
  "suite": "fixture",
  "note": "Historical integration fixture, intentionally absent from the public suite."
 },
 "sqlite-session-semantics.mjs": {
  "suite": "core"
 },
 "sqlite-session.mjs": {
  "suite": "core",
  "note": "LARGE_ANSWER selects quote mode so large values stay correct. It is not a suite speed gate."
 },
 "started-d1-hold-d1.mjs": {
  "suite": "core"
 },
 "started-closed-carrier-d1.mjs": {
  "suite": "core"
 },
 "started-d1.mjs": {
  "suite": "core"
 },
 "started-auto-events-cleanup-d1.mjs": {
  "suite": "core"
 },
 "started-finished-d1.mjs": {
  "suite": "core"
 },
 "started-display-title.mjs": {
  "suite": "core"
 },
 "started.mjs": {
  "suite": "core"
 },
 "status-footer-ui.mjs": {
  "suite": "core"
 },
 "status-footer.mjs": {
  "suite": "core"
 },
 "story-filters.mjs": {
  "suite": "core"
 },
 "submit-validation.mjs": {
  "suite": "core"
 },
 "suite-gate.mjs": {
  "suite": "support",
  "note": "Helper that skips nonFunctional callbacks unless IPTV_TEST_SUITE=non-functional. Executing this file runs no check."
 },
 "synopsis.mjs": {
  "suite": "fixture",
  "note": "Historical integration fixture, intentionally absent from the public suite."
 },
 "test-pass-record.mjs": {
  "suite": "core"
 },
 "test-classification.mjs": {
  "suite": "core"
 },
 "timeless-documentation.mjs": {
  "suite": "core"
 },
 "titles.mjs": {
  "suite": "fixture",
  "note": "Historical integration fixture, intentionally absent from the public suite."
 },
 "tmdb-connection.mjs": {
  "suite": "core"
 },
 "tmdb-retirement-decisions.mjs": {
  "suite": "core"
 },
 "tmdb-tv-identity.mjs": {
  "suite": "core"
 },
 "tmdb-tv-runtime.mjs": {
  "suite": "core"
 },
 "tmdb-watchlist-credits.mjs": {
  "suite": "core"
 },
 "scratch-dir.mjs": {
  "suite": "support",
  "note": "AIR-995 library: scratchDir(prefix), a temporary directory removed by its creator on a passing exit. Executing this file runs no check; tests/tmp-scope-leak.mjs does."
 },
 "tmp-scope.mjs": {
  "suite": "support",
  "note": "AIR-995 library: first import of a test file; gives a file run on its own a private iptv-direct-* temporary root removed on a passing exit. Executing this file runs no check; tests/tmp-scope-leak.mjs does."
 },
 "tmp-scope-leak.mjs": {
  "suite": "core"
 },
 "unscheduled.mjs": {
  "suite": "fixture",
  "note": "Historical integration fixture, intentionally absent from the public suite."
 },
 "url-state.mjs": {
  "suite": "core"
 },
 "user-read-memory.mjs": {
  "suite": "split",
  "kind": "performance",
  "note": "AIR-586. Equivalence of the programme, view and Finds answers on the projected Discovery catalog (generated bundle) and the D1 projected read stay in core. The production-sized live heap (forced GC at every read, at most 88 MB) of the four user reads one after the other is scenario user-reads-memory-production-size."
 },
 "view-index-seed-membership.mjs": {
  "suite": "core"
 },
 "view-index-d1-export.mjs": {
  "suite": "core"
 },
 "view-index-d1-source.mjs": {
  "suite": "core"
 },
 "view-index-membership-parity.mjs": {
  "suite": "core"
 },
 "viewing.mjs": {
  "suite": "core"
 },
 "watchlist-chance.mjs": {
  "suite": "core"
 },
 "watchlist-event-ratings.mjs": {
  "suite": "core"
 },
 "xmltv-categories-observation.mjs": {
  "suite": "core"
 }
};
export const SUITES=['core','non-functional','split','support','fixture'];
export const NON_FUNCTIONAL_KINDS=['mutation','performance','rehearsal'];
const REPO_TESTS=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..','tests');

export function entryOf(file){
 return FILES[file]??null;
}
// files is the directory listing already limited to *.mjs. suite is core, non-functional or all.
// A directory other than this repository's tests/ folder is not classified: every file is runnable, which is how the runner's own fixtures work.
export function selectSuite(files,directory,suite){
 if(path.resolve(directory)!==REPO_TESTS)return files;
 const wanted=suite==='all'?new Set(['core','split','non-functional']):suite==='non-functional'?new Set(['non-functional','split']):new Set(['core','split']);
 const selected=[];
 for(const file of files){
  const entry=FILES[file];
  if(!entry){const error=new Error('unclassified test file '+file+'; add it to scripts/test-classification.mjs');error.code='unclassified';throw error;}
  if(entry.suite==='support'||entry.suite==='fixture')continue;
 if(entry.parked)continue;
  if(wanted.has(entry.suite))selected.push(file);
 }
 return selected;
}
