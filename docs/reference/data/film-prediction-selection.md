# Computed selection planner (dormant, node P5 of ADR 0245)

Module: `src/film-prediction-selection.js` ([AIR-885](https://trello.com/c/cvZ2CoQN), [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 3, 4, 6, 7, 15 and 16, Accepted). Built on the relational repository tables of [P2](film-prediction-repository.md) (schema 0064) and the canonical model-input basis of P3 (`src/prediction-model-input.js`). Offline proof: `tests/film-prediction-selection.mjs`; evidence: [AIR-885](../../evidence/prediction/air-885-p5-selection-planner-2026-12-09.md).

**Status: dormant.** No Worker file, route, runner, submit path or reader imports it (asserted). It issues SELECT statements only: no write, no verdict memo, no queue row, no progress cursor, no lease, no R2, no network, no model. The legacy queue document and `buildPredictionQueue` keep serving unchanged. A dry run and a real selection are the same call (a selection writes nothing in either case), so a dry run is the exact preview. Retirement of the queue document is P12, not this node.

## What it computes

`createSelectionPlanner(db, {providers, verdictOf, now, pageSize, retryBudget})` returns `select`, `inspect`, `diagnostics`, `page` and `planStatements`.

`select({size, context})` returns one manifest, `{ids, recovery, ordinary, outcome, unfilled, skippedMigration, unclassifiedTail, measured}`. `context` is the active target tuple of ADR 0035, every axis required and independent: `{now, profileHash, profileVersion, fingerprintSchemaVersion, fingerprintPromptVersion, predictionPromptVersion}` (the planner reads no profile authority). `profileVersion: null` is the explicit unknown and keeps every current prediction a candidate; a missing axis is `invalid_context`, never ignored. The fingerprint prompt is compared with the current generation's, the prediction prompt with the version's, the fingerprint schema with both, so a change of one axis does not label the other contract different. The whole tuple, with a per-axis `differs`, is part of the facts `verdictOf` receives. The manifest follows decision 6 exactly:

- **Readiness before order (Q1).** A Film is ready when it is eligible (admitted, not retired or redirected, not documentary or concert, lid-only exclusion closed), its model input is available, it is not exhausted (`attempts >= 10`, ADR 0152), not in backoff (`retry_at` in the future) and not staged. A backed-off or exhausted Film never blocks a ready lower one.
- **Needs work.** No current pointer or a `conflict` pointer is `missing`. A current pointer is `refresh` when its current fingerprint generation is missing or invalidated, the bound fingerprint hash differs from the current one, the stored material basis of **either owner** (the current version, or the current fingerprint generation: ADR 0245 decision 7 records one basis per owner) differs from the current one (proven change), or a recovery intent denies its version. A profile hash or version, schema version or prompt version difference of the version **or of the current generation** is refresh only when the residual verdict says `stale`. An unknown legacy basis is not work (B1, no mass regeneration), and an unknown basis version (on either side) is a candidate that is neither fresh nor stale by that fact.
- **SQL-exact necessary predicate (decision 3).** `possibly` is a no-false-negative condition over every authoritative input and is computed in D1; a Film is excluded by it only when every input is present, equal and clean. The residual compatibility verdict (ADR 0035) is evaluated in code on the page by the injected `verdictOf(facts)`, which receives the full applicable inputs (version and generation profile, schema and prompt versions, bound and current hashes, basis facts) and answers `{verdict: 'compatible'|'stale'|'unknown', migration: boolean}`. **`unknown` is typed, never work and never proof of absence:** an `unknown` verdict, a missing or malformed answer, a missing migration class of a Film that needs work (missing work included, so the M2 share cannot be bypassed) and the absence of any `verdictOf` end the traversal `unknown` at that Film, because neither the order nor the migration share can be proved past it. `select` then returns the proven prefix, the Film in `unknownFilms` and the reason; `inspect` reports `workUnknown` and `unknownReason`. A known `stale` verdict is encoded separately from a failed read.
- **Categories and order (P2, F1, U1).** Hot, Watchlist, proven not watched, unknown, proven watched; first match wins. Inside Hot the exact order of `buildPredictionQueue` (rank, expiry for rank 0 only, available now or today, missing before refresh, non-migration before migration, earliest start, `discoveredAt` descending, `film.id`); inside the others F1. The sort key is computed by D1; the F1 rule "non-migration before migration" inside a group of equal keys is applied by holding the group's migration Films until the group ends, so a consumer that stops early never reads the rest of the group.
- **Composition (R2, M2).** `R = N >= 2 ? max(1, floor(0.4 N)) : 0` protected recovery slots read as the first `R` of the recovery order (an indexed anti-join separates recovery from the ordinary fill; no intent is evaluated eagerly); one ranked ordinary fill across migration and non-migration with the migration share `ceil(0.5 S)` limiting only competition; the skipped migration Films and then the remaining recovery candidates fill unused slots **only on a proven exhaustion**.
- **Typed ending.** `filled` (the tail is not scanned and is reported `unclassifiedTail`, never empty), `exhausted` (the keyset frontier is empty), `resource_limited` (a concrete allowance such as `budget.statements` was reached) or `unknown` (a read failed or was incomplete, a provider broke its one-row-per-Film contract, a Film appeared twice because a key or category moved between pages, or a verdict or migration class could not be proved). The last two never widen the recovery or migration share and never descend. A read counts only when D1 reports a successful result with an array of rows: a missing or malformed result is `read_incomplete`, never an empty page. A Film appears at most once in a manifest; a repeat is an `inconsistent_read`, not a silent drop. Pinned-run fencing of the traversal against concurrent writers belongs to P6; the planner only fails closed on an inconsistency it can see.

`inspect(filmIds, context)` answers eligibility, readiness, category, work class, possibility and flags for named Films with the same predicates. `diagnostics(context)` returns, per category, the SQL frontier (`possibly`, an **upper bound**), the exact `missing` and `provenRefresh` counts, `unclassified` (the rest of the frontier: compatible predecessors, unknown legacy basis, version differences only the verdict decides; no proven age) and the derived age of the oldest ready **exact** work, `now - ready_since` with `ready_since = max(need arose, input availability, end of the last backoff)` (ADR 0245 decision 3; nothing is stored). The need arose at admission for a missing prediction and at the typed `need_arose_ms` fact of the owning domain for a proven refresh; without that fact the age of a proven refresh is **unknown** (`unknownAge`), never replaced by the admission time. The model input availability time is a required readiness timestamp: missing work or a refresh whose provider does not know it is also unknown-age (never a substituted 0); only the backoff is optional (no backoff has no end). When any exact-work age is unknown, `oldestAgeMs` is the oldest **known** age and `oldestAgeIsLowerBound` is true. `diagnosticDifferences(manifestIds, queueIds)` reports differences against the stored queue as a **diagnostic**; the queue is not an oracle.

There is no arbitrary cap: `pageSize` (default 100) is an engineering page of the keyset, never a stop. The numbers `BATCH_SCAN_LIMIT` and `RECOVERY_SCAN_LIMIT` of the queue document are not used.

## Facts of other domains: typed relations (gates X1 to X4)

Every provider is **one row per Film at most**; the statement counts the rows per Film and a Film with several rows ends the traversal `unknown` (`provider_not_unique`), never deduplicated into a complete answer. A provider is `{sql, binds}`, one indexed SELECT of the owning domain returning the columns below; the planner embeds it as a join keyed by `film_id` so D1 computes readiness and order in one statement and no collection is decoded in code. The planner owns none of these facts.

| Provider | Columns | Gate | Without it |
| --- | --- | --- | --- |
| `admission` (required) | `film_id, discovered_ms, eligible, model_input_ready` [, `input_available_ms`] | X1, X2 | `provider_required` |
| `hot` | `film_id, rank (0 or 1), expires_in_ms, available, earliest_start_ms` | X3 | nobody is Hot |
| `membership` | `film_id` | Watchlist | nobody is a member |
| `watched` | `film_id, state ('true' or 'false')` | X4 | every Film is `unknown` (U1) |
| `start` | `film_id, earliest_start_ms` | X3 | no start tie-break |
| `recovery` | `film_id, cohort_ms, denied_version_id` (active, unexpired, cohort-matching intents only) | recovery re-key (P8) | no recovery |
| `basis` | `film_id` and the current basis in the `BASIS_COLUMNS` of P3 (`basis_version` required) | X2 | no Film is proven same: every Film stays a candidate and no material staleness is selected |
| `need` | `film_id, need_arose_ms` (activation of the profile or contract, or the material field change time) | X2, P6 | the age of a proven refresh is unknown |

`watchedStateOf(read)` is the three-valued conversion (only explicit evidence gives true or false). Concrete production providers are the work of the owning gates and of the runner wiring (P6); this node ships none and activates nothing.

## Cost model, measurements and what is not claimed

What a statement returns and decodes is bounded (one page, one verdict call per page); what D1 reads is measured in SQLite VM steps, the offline proxy of the rows read, by `tests/film-prediction-selection.mjs` (block 19) on the real schema:

| Workload (manifest N = 100, page 100) | Catalog 2,000 Films | Catalog 8,000 Films | Reading |
| --- | --- | --- | --- |
| Filled by Hot | 94,458 steps | 94,458 steps | independent of the catalog: the statement walks the Hot relation and probes the admitted set by `film_id` |
| Filled by Hot and Watchlist | 138,626 | 138,626 | independent of the catalog: Watchlist walks its membership relation |
| Filled by the Cold categories | 1,131,014 | 4,491,014 | linear: a Cold page scans the admitted set (~560 steps per Film per scan) |
| Cold rejected prefix of 1,500 + 20 ready | 5 scans of the admitted set (7.3 M steps at 1,520 Films) | | pages grow 100, 200, 400, ...: 5 scans, not 16 |

Delivered access (no schema, no memo, no persisted state): every category above Cold, and the recovery order, is driven by its own relation (`hot`, `membership`, `recovery`) with a fixed join order, so a manifest those categories fill never reads the admitted set; the ranking is unchanged because the tier is the first sort key. A segment whose provider is not configured costs no statement. Within a segment the page grows geometrically up to `pageCeiling` (default 2,000, an engineering bound of the decoded rows in memory, never a stop), so the admitted-set scans of a long rejected prefix grow with its logarithm. The held and skipped migration Films and the identities claimed against repetition are bounded by the requested manifest size and what is dropped is counted (`heldDropped`, `skippedDropped`, `retainedIdentities`); a measured many-group case (300 Hot migration Films in 300 distinct groups) retains at most `2 * N` identities. The stable-read contract is: ranking assumes the facts do not change between the pages of one traversal; a detectable repetition fails closed (`inconsistent_read`); fencing a traversal against concurrent writers is P6.

**Remaining gap (real, measured, not postponed to activation).** The Cold categories (not watched, unknown, watched) are ordered by `(tier, has_prediction, earliest start, discoveredAt desc, film.id)`, a key that spans four domains (Personal, Predictions, Availability, admission), so no existing single index delivers that order and each Cold page scans the admitted set and sorts it with a temporary B-tree. A migration-only Cold group is read to its end for the same reason: the migration class is a residual verdict (ADR 0035), so absence of a non-migration Film behind it can only be proved by reading the group (measured: a group of 400 at N = 1 or 5 examines 400 Films; memory stays at N). Alternatives evaluated offline: (1) category drivers, geometric pages and bounded retention are delivered above; (2) a bounded one-pass selection does not remove the scan, and the residual rejection needs more rows than any fixed LIMIT, so it only repeats the page; (3) the ADR 0035 compatibility as a SQL-exact fact would make the migration class and the rejection SQL-visible and end both the residual calls and the group read, but needs a registry-derived fact per Film; (4) an index-order Cold traversal needs one ordered fact per Film that combines the four domains. Neither (3) nor (4) is created here and no memo or projection is approved by default: each would need a separate decision with its source of truth, invalidation, write cost and the alternatives above. `measured` reports statements, rows returned, pages, examined, rejected, held and retained counts per traversal. Not delivered: the runner and submit on the new contract (P6), the concrete providers, the comparator (P4), the baseline (P10), the cutover (P11); the P0 memo-invalidation scenarios stay not delivered because no memo is created.

### Round 3: research on a full single pass over Cold (test-only, not part of the planner)

The shipped planner has one Cold traversal: the keyset pages above. A full single pass (read every Cold range, keep the top-N non-migration and migration candidates and the first unclassifiable one, replay in key order with the M2 cap) was built as a
TEST-ONLY harness in `tests/film-prediction-selection.mjs` (`researchSinglePass`, ordinary candidates only, no recovery composition) and is not available through the planner API. Its P0 parity (61/61 cases) was shown at commit `9b905bd`, before the code left the planner.

Measured results (SQLite VM steps as the proxy for D1 rows read, offline fixtures):

| Cold workload | keyset | research single pass |
| --- | --- | --- |
| 6,000 rejected Films then 20 ready (beyond `pageCeiling` 2,000) | 40,860,778 steps, 10 fact statements, 6,020 rows classified | 6,232,785 steps, 4 ranges of up to 2,000 rows (8 statements), 6,020 rows classified and 6,020 residual rows, 20 replayed, peak top-N buffer 20 |
| manifest filled by the first Cold candidates, 8,000 Films | 4,491,014 steps | 5,256,407 steps (no early stop) |

`peakTopN` is the size of the top-N and first-unclassifiable buffers only, not the whole live memory (one range of up to 2,000 decoded rows is live beside it).

Divergence, asserted as a regression (test block 22): the single pass reads every Cold range before yielding one candidate. On a 2,600-Film Cold catalog with a manifest of 5, keyset fills inside a 6-statement allowance, the single pass ends
`resource_limited` with no Cold selection under a 3-statement allowance, and a late range or verdict failure ends `unknown` on the single pass while keyset is unaffected. It does not satisfy the early-stop and fault contract of ADR 0245 and no production semantics are pursued for it.

Index-order experiment (hypothesis, measured negative): a `(discovered_ms DESC, film_id)` index on the admission fixture changed the admitted-set scan to an index walk but the CTE chain still ended in a TEMP B-TREE (about 580k steps at 3,000 Films), so the computed-order CTE cannot early stop.
The open investigation is a flat per-stream plan over owner-maintained ordered facts (see the evidence file for its status).

### Round 3 feasibility: flat per-stream statements over owner facts (offline, measured; concept brief)

Premise tested: can the Cold order be walked from owner-maintained ordered facts instead of the CTE chain, so that a filled manifest stops early and a rejected prefix is one walk? Offline fixtures only (the X1 to X4 provider contracts are not delivered, the
fixture relations stand for them); no schema was applied. Uniqueness is the owner key (`film_id` is the primary key of each relation), not a global COUNT. The residual verdict and migration class stay the planner's residual; F1, M2 and R2 are unchanged.

| Stream (group: watched state unknown, tier 3) | Access path (EXPLAIN) | VM steps |
| --- | --- | --- |
| no start, pointer absent, early fill (2,000 and 8,000 Films) | `SCAN a USING INDEX fx_adm_disc` plus keyed probes; no TEMP B-TREE, no window, no CTE | 6,712 and 6,712 (CTE chain: 94,458 to 4,491,014) |
| no start, pointer absent, 6,000-Film rejected prefix then 20 ready | one index walk | 103,353 (keyset 40,860,778; research single pass 6,232,785) |
| no start, pointer present (6,000 decoded rows, one statement) | `CROSS JOIN` fixes the order: admission index walk, pointer and version by key, no sort | 450,016 |
| known start, distinct starts (3,000 and 6,000 Films) | `SCAN s USING COVERING INDEX fx_start_by_start`, partial sort of the remaining key | 7,473 and 7,473 |
| known start, ONE equal-start group (3,000 and 6,000 Films) | same plan; `TEMP B-TREE FOR RIGHT PART OF ORDER BY` sorts the whole equal group | 198,216 and 396,216 (linear in the group) |
| recovery driver (2,000 and 8,000 Films) | its own small relation | 15,398 and 15,398 |

Indexes: `fx_adm_disc (discovered_ms DESC, film_id)` on the admission fact (owner: admission/discovery writer) and `fx_start_by_start (earliest_start_ms, film_id)` on the availability start fact (owner: availability/EPG writer) are PROPOSED, not existing;
everything else is a keyed probe on existing primary keys (pointer, version, retry, stage) or on the X1 to X4 fixture keys. Cost: one secondary index entry per admitted Film (admission) and per Film with a known start (availability), maintained by the owning writers in the same statement
that writes the fact; no Predictions-owned copy, no memo, no invalidation protocol beyond the owner's own write.

Open and not claimed: (1) a large equal-start group costs a partial sort of that group per statement (linear, measured); an index cannot give the complete key `(start, -discovered, id)` across two owners, so that group needs either a bounded group traversal (as the migration-only
group does) or an owner fact that carries both columns; (2) the groups of the full key (watched state x pointer presence x start known or absent, plus the Hot and Watchlist tiers) must be merged in strict key order, which needs one statement per group (about 6 for Cold) and a bounded k-way merge;
(3) the residual migration-only group still has to be traversed to prove that no competing non-migration Film follows (an equal group beyond `pageCeiling` was not re-measured here); (4) these statements are prototypes, not shipped and not exact-P0-verified.
Recommendation: pursue the minimal owner-index route (the two proposed indexes plus per-group flat statements and a bounded merge) as the ADR-compliant Cold design, decide the equal-start handling explicitly, and bring it to the owner as an amendment-free implementation plan; a full-pass amendment is not recommended
(it loses early stop and the fault behaviour, test block 22).

