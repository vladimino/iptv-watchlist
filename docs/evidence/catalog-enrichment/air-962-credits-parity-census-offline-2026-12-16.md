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

- The plan is the persisted `catalog_enrichment_state` rows `part='credits'`, exactly as the producer writes them (`src/catalog-enrichment-producer.js`, the credits block). Superseded slots (`not_applicable`, `superseded_plan`, no expected set) are excluded and counted. A plan is **coherent** only when one credit source (`letterboxd` or `tmdb`, never Wikidata) holds it, the live slots are exactly `0..total-1`, all agree on `digest`, `total` and gaps, chunks hold `CHUNK_SIZE` items, items are unique supported `(person_id, role)` pairs in the source's namespace, the recomputed `expectedDigest` equals the stored digest and `source_version` is uniform. Anything else is `plan_incomplete` with a closed reason.
- **A complete digest is not a current plan.** Currentness is read from the real lifecycle: the Film row must be `active` and not `check_anchors`, its recorded `applicable` list must include the source, all slots must carry one non-null `anchor`, exactly one trusted non-conflicting `film_external_id` of the plan's scheme must equal that anchor and the Film row's recorded anchor, `source_version` must be present and no sibling slot may be pending. A coherent plan that cannot be proven current is `plan_unproven` (film row absent, anchor check pending, anchor facts not recorded, anchor ambiguous or differing, `source_version` absent, sibling pending); a plan whose source or anchor is no longer applicable or was changed is `plan_stale`. Mixed per-slot refresh epochs alone are not stale (epochs are per slot). A slot still `due`/`active` with an expected set is `plan_resumable`.
- The comparison is by `(person_id, role)` pair after `person_redirect` resolution on both sides (a chain beyond `REDIRECT_HOPS` is `unknown:redirect_unresolved`, never a guess). It is the **full supported set**, not a UI cap and not "one slot complete". Pair counts exist for every coherent plan class, so a stale or unproven plan is still measured.
- Classes are mutually exclusive: `identity_conflict`, `no_plan`, `pending_no_expected:{needs_attention|deferred_repair|due|active}` (pending work is never hidden by typed rows), `no_credit_source:<typed reason>` (`credits_namespace_not_applicable`, `other_credit_source`, `source_not_applicable`), `typed_gap:credits_other_namespace`, `plan_incomplete:<reason>`, `plan_resumable`, `plan_unproven:<reason>`, `plan_stale:<reason>`, `plan_current`, `unknown:redirect_unresolved`.
- **Closed vocabularies.** A raw database reason or gap name never becomes a report key: an unknown reason is counted as `untyped_outcome`, an unknown gap name as `other_gap`, a name is never emitted. Gap lists are copied to every slot by the producer, so they are counted **once per plan**; diverging copies are `plan_incomplete:gaps_diverge` and a malformed list `gaps_malformed`. Contradictory live rows (for example a typed outcome beside a live expected set) are `plan_incomplete:contradictory_rows`.

## Consistency, STOP and unknown

Not one atomic snapshot (D1 offers none without a replica copy): **page-consistent and dated**. The earlier lossy per-Film COUNT/MAX/SUM witness (which also tolerated a 5% drift and skipped the closing read for an empty catalog) was replaced after review by a **double collect of the compared rows**:

- Each page of keys, state rows, credit rows, anchor facts and the redirect rows its Persons touch is collected **twice**; it is accepted only if the two fingerprints are identical. A differing page is collected again once (`MAX_PAGE_ATTEMPTS=2`), otherwise `moved_unresolved`. A same-count in-place change is therefore detected, which the old witness could not.
- **Fixed cohort.** Films with `id <= high_water`, that are not Film redirect sources and not observed additions (`updated_at >= pre_at AND revision <= 1`, with the database-side `pre_at`). The cohort count at the start, the members read and the cohort count at the end must agree, otherwise `coverage_unaccounted`. Films admitted during the run or above the high water are counted separately as additions and never fail the run. The closing read always runs, also for an empty catalog. Film ids are derived from external keys and are not monotonic, so the high-water pin is a bound and the cohort accounting is the proof.
- Keys must be strictly increasing and inside the range (`keys_not_monotonic` is a STOP); swapped, skipped, duplicated and vanished members are all caught.
- `film_person_authority` is read at the start and the end (`marker_changed` STOP); a closed or missing marker stops before any page. The CLI also pins the replica bytes (SHA-256 at the start and the end; a change is STOP `replica_changed`).
- Verdicts: `consistent`; `unknown` (`read_failed`, `moved_unresolved`, `films_unknown`, `coverage_unaccounted`); `stop`. An unread Film is never counted as missing or `no_plan`. The D6 catch-up state (`open`/`closed`/`absent`/`unknown`) is stated in the report.

## Output contract and the AIR-897 section 3 mapping

Aggregate only: no Film id, Person id, title or name, no digest value (a test scans the serialized report). `claims` states `liveParity:false, retirementReady:false` and that currentness is proven only against the anchor facts the Film row records and the trusted external ids read.

| AIR-897 section 3 input | Report field |
| --- | --- |
| Plan identity: current `sourceVersion`, epoch, digest and `total`, superseded slots excluded | `planIdentity` (`filmsWithPlan`, `digestVerified`, `sourceVersionPresent`, `refreshEpochMixed`, `totalSlotsHistogram`, `supersededSlotsExcluded`, `pendingSlotFilms`) |
| Pair coverage: every expected pair against `film_person_credit`, missing and extra per Film class | `pairs[<class>]` (expected, actual, matched, missing, extra, by role, same and other namespace, exact-parity Films) |
| Typed gaps and absence apart from "no plan yet" and "plan incomplete" | `classes` (`no_plan`, `pending_no_expected:*`, `no_credit_source:*`, `typed_gap:*`, `plan_incomplete:*`, `plan_unproven:*`, `plan_stale:*`) and `gaps` (once per plan) |
| Aggregate only, with the snapshot or watermark it was read at | `snapshot` (kind `page_consistent`, `atomic:false`, marker start/end, catch-up, high water pinned), `readAt`, `accounting` (cohort at start and end, classified, additions, retries) |
| Cost | `cost` (`statements`, `statementBudget`, `rowsReturned`, `rowsRead` and `rowsReadAvailable`; `rowsRead` is `null`, never 0, when the reader supplies no `meta.rows_read`) |

## Statements, caps and budget

Pinned SELECT texts (`READ_STATEMENTS`; the digest is printed by `--status`), parameters bound, every text checked by `assertReadOnly` before it leaves the process, a reported write is a STOP. Each page statement is `LIMIT cap+1` with caps of `pageSize x 40` state rows, `x 50` credit rows, `x 8` anchor rows and `x 100` person ids; exceeding a cap is `CensusStop('page_row_cap_exceeded')` rather than a truncated answer. Redirect lookups go in batches of 500 with a bounded hop count. `statementBudget` (`6 + pages x perPage`, `pages = ceil(cohort/pageSize)+1`, two attempts per page) is enforced as a hard cap, and `--max-statements` lets an authorization set a lower hard cap; the run stops at it and never truncates. It is a correctness bound for a bounded run, **not** a Paid-plan quota gate.

The digests printed by `--status` pin **this file and these statements only**. They do not authorize, pin or describe any production adapter; a production run needs its own operation-specific authorization.

## Review follow-up (Controller HOLD on the first version)

| Finding | Fix |
| --- | --- |
| P1.1 digest is not currentness | lifecycle-aware classes above; Wikidata is not a credit source; anchor facts included or `plan_unproven` |
| P1.2 lossy witness | double collect of the compared rows, fixed cohort, strict key checks, additions separate from unaccounted members, closing read always |
| P1.3 typed outcomes | classes grounded in the producer's settle outcomes, closed vocabularies, gaps once per plan, pending and contradictory rows flagged |
| P2 caps, rows_read, catch-up, handoff | per-page row and id caps, `rowsRead:null`, catch-up state stated, this page and the AIR-897 mapping refreshed, digest scope wording |
| Process | current `main` merged into the branch; no production read, producer, EPG, Person, schema or ADR change |

## Verification performed (all offline)

| Check | Result |
| --- | --- |
| `node tests/catalog-credits-census.mjs` on the real migration chain | OK: full supported set (120 pairs in three slots, a person as director and actor), real lifecycle shapes (no Film row, `check_anchors`, NULL `source_version`, anchor removed or corrected, mixed epochs not stale, Wikidata not a source), pending versus typed versus untyped outcomes with sanitization, gaps once per plan and diverging copies, redirects and Film redirect exclusion, closed marker and read failures, same-count payload mutation, persistent movement, redirect change between collects, swapped, skipped, duplicated and vanished keys, additions inside and beyond the high water, an empty catalog with its closing read, row caps, statement budget as a hard cap and a lower `--max-statements`, `rowsRead:null`, read-only gate, byte-identical database, the src import boundary, CLI envelope |
| Defects found by the tests and fixed in the same change | a person-redirect chain beyond the hop cap was resolved to a mid-chain id (now `unknown:redirect_unresolved`); the statement budget was reported but not enforced as a cap |

## Limits

- Nothing was read from production. The census numbers for production do not exist yet.
- Fixture databases are synthetic; population-scale cost and the real distribution of classes are a measurement of the later run.
- Page-consistency is not atomicity; the `consistent` verdict says so and does not round it up.
- Currentness is checked against the anchor facts the Film row records and the trusted external ids; an other-owner claim and a tmdb retirement are not re-derived, and an anchor signal that no consumer has processed is not visible to a read-only census.

## Residual production envelope (for AIR-817; not run, not authorized here)

A single census after D6 is Done and this delivery is merged, as an operation-specific authorization on AIR-817 that names: the operator digest and statement digest from `--status` (which pin this file and statements only), the page size (default 100), the hard `--max-statements` cap, and the closing and catch-up expectations. This delivery contains **no production reader**: the engine accepts any `read(sql, params)` and refuses everything that is not a pinned SELECT; the run card supplies a thin SELECT-only paced reader over the existing D1 REST adapter (`scripts/d1-adapter.mjs`) under that authorization, and that adapter needs its own review. The sanitized report goes to AIR-897 before any EPG credits retirement; no second sweep and no new prerequisite for X2. EPG credits retirement remains a separate approved slice on AIR-817.

Documentation impact: this page, the [evidence registry](../README.md) and the [catalog-enrichment reference](../../reference/domain/catalog-enrichment.md). No ADR, schema, runtime, Mermaid or runbook change.
