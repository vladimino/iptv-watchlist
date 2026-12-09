# AIR-877 S4 stage 1: retire the search-index maintenance gate (offline implementation)

Date: 2026-12-09. Card: [AIR-877](https://trello.com/c/2VbBwzmE). Scope: the stage 1 change specified by the [S4 GO envelope](air-877-s4-go-envelope-2026-12-08.md) and ordered by the Coordinator handoff on the card ([comment](https://trello.com/c/2VbBwzmE#comment-6b196a87705ebfe98ab15f33)). **This document is offline implementation evidence. It does not enable anything in production, and the change it describes is not to be merged or deployed before the owner disposition and the scoped owner GO on the maintenance enable are recorded on the card** (a merge to `main` deploys). No production read, write, flag, Task, schema or backfill was run for it. Stage 2 (the bounded backfill) is a separate scoped GO after this change is deployed and verified.

## Inputs

- Writer readiness: [AIR-878 W1](air-878-s5b-w1-measurement-2026-12-08.md) (production D1 read-only, zero owner reclassification drift, heaviest real unit 43 aliases) and [W2](air-878-s5b-w2-measurement-2026-12-09.md) (shadow provider-path experiment: six real unsplit atomic batches, at most 37 statements, no fit refusal; ordinary owner edit 14 and unchanged recommit 5 statements, the edited survivor's exact term and sort readback). The Coordinator accepted it in the measured scope under owner decision A ([card comment](https://trello.com/c/2VbBwzmE#comment-6b196ba3e87942fb2badf3f5)): no observed material fit issue, no speculative optimization. The accepted limits of that evidence stay limits: `mergeFilms` had no eligible pair per envelope, provider raw bind sizes are offline reconstruction, no independent pre-commit shadow reclassification or exact actual owner-link parity (W1 drift 0 against a retrospective 13 versus the actual 14), the index was empty, and metadata enforce and merge were not measured.
- The technical exit condition recorded in `src/film-search-index-writer.js` is met: every writer of `tests/film-search-writer-inventory.mjs` is covered (50 of 50 entries, 65 of 65 literal sites, AIR-808 S3.6).

## What changed

| Area | Change |
| --- | --- |
| `src/film-search-index-writer.js` | `FILM_SEARCH_INDEX_MAINTENANCE`, the `OFFLINE_TEST_SLOT` and `filmSearchIndexMaintenanceActive()` are removed. |
| `src/film-search-index-unit.js`, `src/film-localization-reconciler.js`, `src/film-search-backfill.js` | The three planner guards, the reconciler's assessment, v1-gate and parity guards and the operator's `film_search_backfill_maintenance_dark` refusal are removed with their now unreachable branches. The schema state (`absent` legacy, `present` maintained, `inconsistent` fail-closed) is the only decision, unchanged. The parity report's initial `schemaState` placeholder is renamed from `'dark'` to `'unread'` (it is only visible when a stop precedes the schema read). |
| `scripts/bundle-scope.mjs`, `build.mjs` | The `closeFilmSearchGate` transform and its call sites are removed; the three scope preambles no longer name the function. The built Worker contains no `FILM_SEARCH_INDEX_MAINTENANCE` or offline-slot text (asserted). |
| `src/mcp.js` | The `film_search_backfill` tool description no longer promises a dark-gate refusal. |
| Tests | `tests/film-search-index-offline-mode.mjs` and its nine imports are removed; `tests/film-search-index-dark-gate.mjs` becomes `tests/film-search-index-schema-states.mjs` (absent schema keeps the legacy domain behaviour of the real v59 chain; a partial schema is the asserted typed refusal for every writer path and the four admission paths, with the existing term rows themselves unchanged and only the coordinator's reserved receipt allowed to change; historical Film seeds commit under a valid owner marker and are asserted; section 1d proves the full-schema non-D1 owner refusal `localization_owner_unavailable` with nothing written and the same call committing once the owner marker is open; no source, build script or built Worker names the retired gate); the reconciler-index and backfill tests make the only remaining non-maintained state, an absent schema, by renaming the two tables away and back; the pinned unit cost of an applied Film-facts unit is 34 queries / 2 batches / 36 round trips (see below). |
| Docs | `docs/reference/domain/film-search.md`, `docs/architecture/film-person-lifecycle.md`, `docs/reference/data/d1-schema.md`, `migrations/README.md`, the localization reconciliation, measurement, D1 migration window and E6 decision-pack runbooks, and the evidence index. Dated historical records keep their wording and say so. |

The writer path stays single: every inventory writer maintains the index in its own fenced batch whenever both tables exist. No second path, flag, queue, schema, migration or reader change was introduced. The reader, route and every consumer stay dark.

## Behaviour after the change (by schema state, as proven offline)

| Schema | Writers | Reconciler and operator |
| --- | --- | --- |
| both 0060 tables present | maintain term and sort rows in their own fenced batch, exact readback | v2 intents, index-only outcome, parity report |
| absent (pre-0060) | the legacy domain behaviour: the same mutation batches, domain reads, outcome and canonical rows as on the real v59 chain (proved by running the current code on both schemas, **not** a byte-for-byte comparison with the pre-retirement writer: the one `sqlite_master` index-schema probe is new and common to both runs, see the extra-read consequence below); no index table is created | legacy v1 path; the operator refuses new effects `film_search_backfill_index_schema_absent`. `restore` proves the index image of a version 2 intent before classifying the receipt, so with the tables missing it refuses typed even for an already-restored receipt; only the `resume_intent` short circuit for a checkpoint that already records the intent `restored` is independent of the image |
| partial | typed `film_search_index_schema_inconsistent`, nothing written (a receipted write leaves only its own reserved receipt; the owner commit reports `owner_review_unavailable`; the projection keeps `localization_owner_unavailable` when the owner domain is not D1) | typed refusal; new operator effects `film_search_index_schema_inconsistent` |

## Consequence measured, not hidden

- **One extra read per Film write.** Every fenced Film writer now makes the one `sqlite_master` index-schema presence read unconditionally (previously skipped while the gate was closed). On the stand-in without 0060 tables, which is what `UNIT_COST` measures, an applied unit goes from 33 / 2 / 35 to 34 / 2 / 36 queries / batches / round trips (the E6 decision pack already documented this 34 / 2 / 36 for an open gate). The pinned numbers, the ceiling formula expectations derived from them (`qUnit` 36, wall ceiling 16 at the test's inputs, `qUnit` 15.3 at a changed share of 0.1) and the mutation pin were updated; the 260-mutant suite still kills every mutant. The production cost with both tables present is the W2 measurement above, not this stand-in number.
- **Index writes now count in `rows_written` of ordinary Film writes**, as measured by W1/W2 (the card's owner decision A: a measured residual, no new cap or gate).

- **A deploy precondition the offline tests surfaced.** With both 0060 tables present, every Film write plans its index unit through `readOwnerReviewToken`, which reads `owner_review_authority` and fails closed with `localization_owner_unavailable` unless `mode='d1'` and `writes` is `open` or `held`. While the gate was closed that read was skipped. About twenty offline fixtures that built the full chain without opening the owner authority therefore failed once the gate was gone and were given the open owner authority their real counterpart has (and the legacy reconciler and repair suites now run on an absent index schema, which is what pins the legacy behaviour; the maintained path is covered by their `-index` companions). **Before the enable deploy the Controller must confirm from an authorized live read that the production owner review authority is `d1` with writes open or held**; this document does not assert it, and no production read was made here.

## Verification (offline)

- `node tests/film-search-index-schema-states.mjs`, `node tests/film-search-backfill.mjs`, `node tests/film-localization-reconciler-index.mjs`, `node tests/film-person-e6-measure.mjs`, `node tests/film-person-e6-measure-mutation.mjs`: green. The writer-slice files (`film-search-index-{admission,localization,merge,owner}-writers`, `-unit`, `-unit-budget`, `film-localization-projection`) run the active path with no slot.
- `npm run build`: green; the bundle carries no gate text.
- Full `npm run test:all` and exact-head CI: recorded in the PR.

## Rollback and non-goals

- Rollback: redeploy the previous source. The writers then stop maintaining the index (the legacy writer behaviour); index rows written meanwhile stay, are stale but harmless while the reader is dark, and are forward-corrected by the stage 2 pages. A code revert is not a data rollback.
- Not authorized or performed: merge or deploy of this change, any production read or write, backfill (stage 2), reader, route or consumer activation, schema, flag or Scheduled Task change, AIR-899 (R1/R2).
