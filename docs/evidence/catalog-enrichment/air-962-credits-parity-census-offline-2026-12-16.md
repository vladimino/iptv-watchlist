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
- **A complete digest is not a current plan.** Currentness is re-derived with the producer's own pure functions (`Plan.computeAnchors`, `Plan.applicableSources`, `Plan.anchorDigest`, `Plan.creditSource`) over the same bounded facts the producer reads (`film_external_id` rows with the other-owner flag and a standing `tmdb_retirement_decision`): the Film row must be `active` and not `check_anchors`, its recorded `applicable` must include the source, all slots must carry one anchor, the anchor now derived for the source must equal it and the recorded one, the recorded `anchorDigest` must equal the digest now derived, the recorded `applicable` must equal the one now derived, the credit source re-derived from the stored namespaces must be the plan's, `source_version` must be present and no sibling may be pending. A coherent plan whose anchor no longer holds is `plan_stale` (`anchor_removed`, `anchor_retired`, `anchor_other_owner`, `anchor_not_held`, `anchor_changed`, `anchor_set_changed`, `applicability_changed`, `source_not_applicable_now`); one whose predicates cannot be proved is `plan_unproven` (`film_row_absent`, `anchor_check_pending`, `film_row_not_active`, `anchor_facts_not_recorded`, `plan_anchor_not_recorded`, `anchor_record_differs`, `anchor_digest_not_recorded`, `credit_source_not_rederivable`, `source_version_absent`, `sibling_pending`). Slot epoch numbers are never equated with the Film epoch and mixed per-slot epochs alone are not stale. A slot still `due`/`active` with an expected set is `plan_resumable`.
- The comparison is by `(person_id, role)` pair after `person_redirect` resolution on both sides (a chain beyond `REDIRECT_HOPS` is `unknown:redirect_unresolved`, never a guess). It is the **full supported set**, not a UI cap and not "one slot complete". Pair counts exist for every coherent plan class, so a stale or unproven plan is still measured.
- Classes are mutually exclusive: `identity_conflict`, `no_plan`, `pending_no_expected:{needs_attention|deferred_repair|due|active}` (pending work is never hidden by typed rows), `no_credit_source:<typed reason>` (`credits_namespace_not_applicable`, `other_credit_source`, `source_not_applicable`), `typed_gap:credits_other_namespace`, `plan_incomplete:<reason>`, `plan_resumable`, `plan_unproven:<reason>`, `plan_stale:<reason>`, `plan_current`, `unknown:redirect_unresolved`.
- **Closed vocabularies.** A raw database reason or gap name never becomes a report key: an unknown reason is counted as `untyped_outcome`, an unknown gap name as `other_gap`, a name is never emitted. Gap lists are copied to every slot by the producer, so they are counted **once per plan**; diverging copies are `plan_incomplete:gaps_diverge` and a malformed list `gaps_malformed`. Contradictory live rows (for example a typed outcome beside a live expected set) are `plan_incomplete:contradictory_rows`.

## Consistency, STOP and unknown

Not one atomic snapshot unless the reader is one. Two observation levels are reported in `snapshot.level`:

- **`immutable_replica`** (the local CLI only): the replica must be a standalone non-WAL SQLite file (a `-wal`, `-shm` or `-journal` sidecar or a WAL-mode header is refused before the run, because hashing the main file cannot witness a WAL), its bytes are hashed at the start and the end, and a changed file or an appearing sidecar is STOP `replica_changed`. Membership identity is then proven by the unchanging file, and only this level may report `consistent`. The residual limit: a writer that changes the file and restores identical bytes is not detectable, so the operator runs it on a copy nobody writes.
- **`observed`** (any other reader, for example a future paced adapter; none is delivered): the strongest verdict is `observed`, never `consistent`. Each page of keys, state rows, credit rows, anchor facts and the redirect rows its Persons touch is collected twice and accepted only if identical (a second attempt, else `moved_unresolved` and the walk halts); every row is checked to belong to the requested Films and to be unique by its real key (`row_ownership_violation`, `row_duplicate`); keys must be strictly increasing and in range; the cohort count (Films at or below the pinned high water that are not Film redirect sources) must be equal at the start, in the Films read and at the end (`coverage_unaccounted`). **Equal counts do not prove equal membership**: a disappearance and an appearance in range can offset, which is why this level states `coverageIdentity: count_only_membership_not_proven` and does not claim a snapshot. The earlier cohort that excluded "observed additions" by the mutable `film.updated_at` and `revision<=1` was removed: no timestamp classifies a Film, and a Film written in range during the run makes the coverage unaccounted. Films above the high water are counted apart (`beyondHighWater`).

An unstable page halts the walk (an empty first collect whose second collect sees a key is no longer a crash; no cursor is guessed). `film_person_authority` is read at the start and the end (`marker_changed` STOP); a closed or missing marker stops before any page; the closing cohort read always runs, also for an empty catalog. Verdicts: `consistent`, `observed`, `unknown` (`read_failed`, `moved_unresolved`, `films_unknown`, `coverage_unaccounted`), `stop`. An unread Film is never counted as missing or `no_plan`. The D6 catch-up state is stated in the report.

## Output contract and the AIR-897 section 3 mapping

Aggregate only: no Film id, Person id, title or name, no digest value (a test scans the serialized report). `claims` states `liveParity:false, retirementReady:false` and that currentness is proven only against the anchor facts the Film row records and the trusted external ids read.

| AIR-897 section 3 input | Report field |
| --- | --- |
| Plan identity: current `sourceVersion`, epoch, digest and `total`, superseded slots excluded | `planIdentity` (`filmsWithPlan`, `digestVerified`, `sourceVersionPresent`, `refreshEpochMixed`, `totalSlotsHistogram`, `supersededSlotsExcluded`, `pendingSlotFilms`) |
| Pair coverage: every expected pair against `film_person_credit`, missing and extra per Film class | `pairs[<class>]` (expected, actual, matched, missing, extra, by role, same and other namespace, exact-parity Films) |
| Typed gaps and absence apart from "no plan yet" and "plan incomplete" | `classes` (`no_plan`, `pending_no_expected:*`, `no_credit_source:*`, `typed_gap:*`, `plan_incomplete:*`, `plan_unproven:*`, `plan_stale:*`) and `gaps` (once per plan) |
| Aggregate only, with the snapshot or watermark it was read at | `snapshot` (`level` `immutable_replica` or `observed`, `atomic`, `coverageIdentity`, `witness`, marker start/end, catch-up, high water pinned, and for the replica CLI its start hash and unchanged flag), `readAt`, `accounting` (cohort at start and end, classified, additions, retries) |
| Cost | `cost` (`statements`, `statementBudget`, `rowsReturned`, `rowsRead` and `rowsReadAvailable`; `rowsRead` is `null`, never 0, when the reader supplies no `meta.rows_read`) |

## Statements, caps, bytes and budget

Pinned SELECT texts (`READ_STATEMENTS`; the digest is printed by `--status`), parameters bound, every text checked by `assertReadOnly` before it leaves the process, a reported write is a STOP. Each page statement is `LIMIT cap+1` with caps of `pageSize x 40` state rows, `x 50` credit rows, `x 8` anchor rows and `x 100` person ids; exceeding a cap is `CensusStop('page_row_cap_exceeded')` rather than a truncated answer. Redirect lookups go in batches of 500 with a bounded hop count.

- **Bytes.** `expected_json`, `gaps_json` and the recorded `applicable`/`anchors` facts longer than `FIELD_BYTES` (65536 UTF-8 bytes, measured with `length(CAST(... AS BLOB))`, never characters) are not transferred (a SQL `CASE` returns NULL and their length) and stop the run (`payload_field_too_large`); the serialized answer of any statement over `MAX_RESPONSE_BYTES` (4 MiB of UTF-8, `Buffer.byteLength`, `maxResponseBytes`) stops it (`response_bytes_exceeded`). The first guard keeps oversized text off the wire; the second is a client-side bound checked on receipt and does not stop the database from reading. A residual production byte envelope per page is therefore, in the worst case, pageSize x 40 state rows x at most four guarded fields of 64 KiB (`expected_json`, `gaps_json`, the recorded `applicable` and `anchors`), bounded in practice by the 4 MiB per-statement limit; the authorization names both values. Nothing is truncated.
- **Statements.** `statementBudget` (`6 + pages x perPage`, `pages = ceil(cohort/pageSize)+1`, two attempts per page) is enforced, and `--max-statements` sets an absolute lower cap that applies from the first statement (a cap of 1 sends exactly one statement before it refuses). Not a Paid-plan quota gate.
- **Measured cost.** `rowsRead` is a number only when every statement carried a nonnegative numeric `meta.rows_read`; otherwise it is `null` with `rowsReadAvailable:false`, and a partial measurement is reported as `rowsReadMeasuredLowerBound` with the count of measured statements. `null`, an empty string, a negative number, NaN or a string are not measurements and are never zero.

The digests printed by `--status` pin **this file and these statements only**. They do not authorize, pin or describe any production adapter; a production run needs its own operation-specific authorization.

## Review follow-up (Controller HOLD on the first version)

| Finding | Fix |
| --- | --- |
| P1.1 digest is not currentness | lifecycle-aware classes above; Wikidata is not a credit source; anchor facts included or `plan_unproven` (completed by P1.1a below) |
| P1.2 lossy witness | double collect of the compared rows, fixed cohort, strict key checks, additions separate from unaccounted members, closing read always |
| P1.3 typed outcomes | classes grounded in the producer's settle outcomes, closed vocabularies, gaps once per plan, pending and contradictory rows flagged |
| P2 caps, rows_read, catch-up, handoff | per-page row and id caps, `rowsRead:null`, catch-up state stated, this page and the AIR-897 mapping refreshed, digest scope wording |
| Process | current `main` merged into the branch; no production read, producer, EPG, Person, schema or ADR change |

### Second Controller review (P1.1a, P1.2a, P2a)

| Finding | Fix |
| --- | --- |
| P1.1a anchor validity and source choice | the producer's pure derivation over bounded read facts (other owner, standing retirement, recorded digest and applicability, stored-namespace credit source); not provable means `plan_unproven`; fixtures for retirement (and a restored one), a competing trusted owner, stale applicability, a changed anchor set, an irreproducible source choice and a missing digest; coherent-plan pair counts are kept for every class |
| P1.2a snapshot and coverage | no `updated_at` cohort; `immutable_replica` only for a verified standalone non-WAL replica pinned by bytes; every other reader is at most `observed` with the identity gap stated; row ownership and uniqueness validated; the empty-first unstable collect halts typed; no new table or watermark |
| P2a hard limits and cost | absolute cap from the first statement, strict `rows_read` validation with a partial indication, a per-field SQL guard and a per-statement response limit with a typed stop, residual byte envelope stated |
| Process | `main` merged again; the evidence states only the guarantees above |

### Third Controller review (P2a.1)

| Finding | Fix |
| --- | --- |
| Byte caps counted characters | the SQL guard and its length projections use `length(CAST(... AS BLOB))` (UTF-8 bytes) and the response accounting and limit use `Buffer.byteLength(JSON.stringify(rows), 'utf8')`; non-ASCII fixtures (40,000 Cyrillic characters are 80,000 bytes) cover both boundaries |
| Stale evidence | the residual byte envelope names four guarded fields; the AIR-897 mapping row states the actual `level`, `atomic` and `coverageIdentity` |
| Process | `main` merged again with all registry and classification entries preserved |

## Verification performed (all offline)

| Check | Result |
| --- | --- |
| `node tests/catalog-credits-census.mjs` on the real migration chain | OK: full supported set (120 pairs in three slots, a person as director and actor), real lifecycle shapes (no Film row, `check_anchors`, NULL `source_version`, anchor removed or corrected, mixed epochs not stale, Wikidata not a source), pending versus typed versus untyped outcomes with sanitization, gaps once per plan and diverging copies, redirects and Film redirect exclusion, closed marker and read failures, same-count payload mutation, persistent movement, redirect change between collects, swapped, skipped, duplicated and vanished keys, additions inside and beyond the high water, an empty catalog with its closing read, row caps, statement budget as a hard cap and a lower `--max-statements`, `rowsRead:null`, read-only gate, byte-identical database, the src import boundary, CLI envelope |
| Defects found by the tests and fixed in the same change | a person-redirect chain beyond the hop cap was resolved to a mid-chain id (now `unknown:redirect_unresolved`); the statement budget was reported but not enforced as a cap |

## Limits

- Nothing was read from production. The census numbers for production do not exist yet.
- Fixture databases are synthetic; population-scale cost and the real distribution of classes are a measurement of the later run.
- Page-consistency is not atomicity; the `consistent` verdict says so and does not round it up.
- An anchor signal that no consumer has processed yet is not visible to a read-only census; the credit source choice is fixed at first planning and is re-derived only from the stored namespaces.
- A reader that is not a verified immutable replica earns at most `observed`; membership identity is not proven there.
- The byte bound per statement is client-side on receipt; the database may already have read the rows.

## Residual production envelope (for AIR-817; not run, not authorized here)

A single census after D6 is Done and this delivery is merged, as an operation-specific authorization on AIR-817 that names: the operator digest and statement digest from `--status` (which pin this file and statements only), the page size (default 100), the hard `--max-statements` cap, the field and response byte limits, the snapshot level the adapter can honestly claim (`observed` unless it reads a verified immutable replica) and the catch-up expectation. This delivery contains **no production reader**: the engine accepts any `read(sql, params)` and refuses everything that is not a pinned SELECT; the run card supplies a thin SELECT-only paced reader over the existing D1 REST adapter (`scripts/d1-adapter.mjs`) under that authorization, and that adapter needs its own review. The sanitized report goes to AIR-897 before any EPG credits retirement; no second sweep and no new prerequisite for X2. EPG credits retirement remains a separate approved slice on AIR-817.

Documentation impact: this page, the [evidence registry](../README.md) and the [catalog-enrichment reference](../../reference/domain/catalog-enrichment.md). No ADR, schema, runtime, Mermaid or runbook change.
