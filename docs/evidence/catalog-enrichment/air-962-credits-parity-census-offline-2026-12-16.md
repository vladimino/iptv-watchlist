# AIR-962: offline full-credits parity census and evidence contract (ADR 0244 node D8b-pre)

Captured 16 Dec 2026 (UTC) on `main` `b1c8eee` (AIR-903 merged). Level **L0: repository code, schema and fixture tests only. No production read or write, no census was run, nothing here claims live parity or authorizes retirement.** Card: [AIR-962](https://trello.com/c/PL4pK1vL), split out of [AIR-817](https://trello.com/c/Rqg2B3EJ) (D8b); the output is the one the X2 card [AIR-897](https://trello.com/c/vdnOqIlv) asked for in [section 3 of the observation envelope](../prediction/air-897-x2-observation-envelope-2026-12-12.md#3-o2-is-the-d8b-census-not-a-second-one). D6 ([AIR-814](https://trello.com/c/qW7SvUlp)) stays the prerequisite of the production census and of the retirement.

## What was delivered

| Item | Path |
| --- | --- |
| Census engine, classifier, local-replica reader and operator CLI | `scripts/catalog-credits-census.mjs` |
| Fixture tests on the real migrated schema (synthetic ids, scratch databases) | `tests/catalog-credits-census.mjs` (core suite) |
| Output contract and semantics | [catalog-enrichment reference, "Offline credits parity census"](../../reference/domain/catalog-enrichment.md#offline-credits-parity-census-d8b-pre-air-962-not-runtime) |

There is **no new API, route, producer, table, flag, queue, migration or mirror**, and no change to the EPG credits writer, per-Film settlement, coverage or Person lifecycle. The only `src/` import of the operator is the pure planner (`src/catalog-enrichment-plan.js`: `CHUNK_SIZE`, `expectedDigest`, `namespaceOf`); no file under `src/`, `wrangler.jsonc` or `build.mjs` references the operator (asserted by the test), so it is unreachable from routes, Workflows and scheduled paths, and compatible with D6 not being Done.

## Method: what is compared with what

Per canonical Film (Film redirect sources excluded and counted), the **current C1 `credits` plan** against `film_person_credit`:

- The plan is the persisted `catalog_enrichment_state` rows `part='credits'`, exactly as the producer writes them (`src/catalog-enrichment-producer.js`, the credits block: the whole expected set as chunk rows of `CHUNK_SIZE`, one `expected_json` `{digest,total,items}` per slot, atomic supersession of old slots by `status='not_applicable', reason='superseded_plan', expected_json=NULL`). Superseded slots are excluded and counted. A plan is **valid** only when one source holds it, the live slots are exactly `0..total-1`, all agree on `digest` and `total`, every chunk but the last holds `CHUNK_SIZE` items, items are unique supported `(person_id, role)` pairs in the source's namespace, the recomputed `expectedDigest` equals the stored digest and `source_version` is uniform. Anything else is `plan_incomplete` with its reason; nothing is inferred from it.
- The comparison is by `(person_id, role)` pair after `person_redirect` resolution on both sides (a chain longer than `REDIRECT_HOPS` is `unknown`, never a guess). It is the **full supported set** (a person who is both director and actor is two pairs; 120 expected pairs span three slots), not a UI cap and not "one slot complete".
- Classes are mutually exclusive: `no_plan` (no credits rows), `no_credit_source` (typed `other_credit_source` / `credits_namespace_not_applicable`), `typed_gap` (`credits_other_namespace`), `plan_incomplete`, `plan_stale` (valid plan, a slot not `complete`), `plan_current`, `identity_conflict` (Film row `identity_disagreement`) and `unknown`. Only plans that are valid (`plan_current`, `plan_stale`) get pair counts: expected, actual, matched, missing, extra, by role, extra in the plan's namespace versus another namespace, films with missing or extra, exact-parity films. Gap names found inside plans (`name_only_credit`, `directors_not_recognized`, ...) are counted apart from "no plan" and "plan incomplete".

## Consistency, STOP and unknown

Not one atomic snapshot (D1 offers none without a replica copy): **page-consistent and dated**. Every page is bracketed by a per-Film witness (`canonical_revision`, count/max `updated_at`/epoch sum of the Film's `part IN ('film','credits')` rows, credit count) read before and after its rows; a Film whose witness moved is discarded and re-read once within an allowance of 5% of the population (provisional, a correctness stop and not a product limit), otherwise it is `moved_unresolved`. `film_person_authority` is read at the start and the end. Verdicts: `consistent`; `unknown` (read failed after one retry, moved Films unresolved, unknown Films, population drift beyond the allowance, `person_redirect` count moved); `stop` (the marker changed during the run). A run whose authority is not `d1`/`open`, or whose marker row is missing, throws `CensusStop` **before any page**. An unread Film is never counted as missing or `no_plan`. The pre-read pins `high_water`; pages read `id > cursor AND id <= high_water`; the closing count shows Films admitted during the run as `populationDrift`. The D6 catch-up state (`open`/`closed`/`absent`/`unknown`) is stated in the report. The limit that remains: `person_redirect` rows are witnessed by count at start and end, not per Film.

## Output contract and the AIR-897 section 3 mapping

Aggregate only: no Film id, Person id, title or name, no digest value (a test scans the serialized report). The `claims` block states `liveParity:false, retirementReady:false`.

| AIR-897 section 3 input | Report field |
| --- | --- |
| Plan identity: current `sourceVersion`, epoch, digest and `total`, superseded slots excluded | `planIdentity` (`digestVerified`, `sourceVersionPresent`, `refreshEpochMixed`, `totalSlotsHistogram`, `supersededSlotsExcluded`, `pendingSlotFilms`) |
| Pair coverage: every expected pair against `film_person_credit`, missing and extra per Film class | `pairs["<class>/<source>"]` (`expected`, `missing`, `extra`, `missingByRole`, `extraByRole`, `extraSameNamespace`, `extraOtherNamespace`, `filmsExact`, ...) |
| Typed gaps and absence apart from "no plan yet" and "plan incomplete" | `classes` (`no_plan`, `no_credit_source:*`, `typed_gap:*`, `plan_incomplete:*`) and `gaps.byName` |
| Aggregate only, with the snapshot or watermark it was read at | `snapshot` (marker start/end, catch-up state, high-water pinned, `person_redirect` counts), `readAt`, `accounting` |

## Statements, budget and cost accounting

Nine pinned SELECT texts (`READ_STATEMENTS`, digest in `--status`), parameters bound, every text checked by `assertReadOnly` before it leaves the process, every answer that reports a write is a STOP. Budget (`statementBudget`, enforced, a function of the eligible population `N0` and the page size `P`): `2 + 2 + 1 + 1 + pages x 10 + rereadPages x 10` statements with `pages = ceil(N0/P) + 1` (page size 100 by default, cap 200). It is a statement-count bound for correctness of a bounded run, **not** a Paid-plan quota gate; the report states statements, rows returned and (when the reader supplies it) `rows_read` per run. Rows read are not predicted here: the pre-read and closing count scan `film` once each, each page reads its Films' plan rows, credit rows and the witness twice; the actual figures are a measurement of the later run.

## Verification performed (all offline)

| Check | Result |
| --- | --- |
| `node tests/catalog-credits-census.mjs` on the real migration chain | OK: exact parity with a Person as director and actor, 120 pairs in three slots plus a superseded slot, missing, extra (same and other namespace), no plan, typed absence, typed gaps (names never reach the report), stale, six incomplete shapes, identity conflict, person redirects (resolved and over-long chain `unknown`), Film redirect exclusion, authority not open STOP, missing marker, retried and persistent read failure, malformed and write-reporting answers, marker change STOP, a Film moving once (re-read) and continuously (`unknown`), page continuity (37 Films by pages of 7, each key once), high-water growth drift within and beyond the allowance, empty catalog, page-size bounds, byte-identical database after a run, pinned statement set, the src import and bundle boundary, CLI arguments (no production target argument), `--status`, `--estimate`, a mode-`0600` report file refused when it exists |
| Defect found by the test and fixed in the same change | A person-redirect chain longer than the hop cap was resolved to a mid-chain id and compared; it is now `unknown` (`redirect_unresolved`) |

## Limits

- Nothing was read from production. The census numbers for production do not exist yet.
- Fixture databases are synthetic; population-scale cost and the real distribution of classes are a measurement of the later run.
- Page-consistency is not atomicity; the `consistent` verdict says so and does not round it up.
- `person_redirect` is witnessed by count only.

## Residual production envelope (for AIR-817; not run, not authorized here)

A single census after D6 is Done and this delivery is merged, as an operation-specific authorization on AIR-817 that names: the operator digest (`--status`, `operatorSha256`), the statement digest (`statementsDigest`), the page size (default 100), the allowance (5%) and the budget formula above. This delivery does **not** contain a production reader: the engine accepts any `read(sql, params)` and refuses everything that is not a pinned SELECT, and the run card supplies a thin SELECT-only paced reader over the existing D1 REST adapter (`scripts/d1-adapter.mjs`, the pacing of `scripts/canonical-person-o2-production.mjs`) under that authorization. The sanitized report goes to AIR-897 before any EPG credits retirement; no second sweep and no new prerequisite for X2. EPG credits retirement remains a separate approved slice on AIR-817.

Documentation impact: this page, the [evidence registry](../README.md) and the [catalog-enrichment reference](../../reference/domain/catalog-enrichment.md). No ADR, schema, runtime, Mermaid or runbook change.
