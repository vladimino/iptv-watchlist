# AIR-885: D1-native Predictions P5, dormant computed selection planner (offline evidence, 9 Dec 2026)

Captured 9 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in. No production read or write, no D1 or R2 mutation, no schema apply or new migration, no model, TMDB, sync or discovery call, no Task, flag, Access, lease reset, retry, backfill or cutover. The schema it runs on is the real chain including 0064 and 0068 and the staged-row table of the auxiliary state.

Scope: node P5 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (decisions 3 to 7, 15, 16), card [AIR-885](https://trello.com/c/cvZ2CoQN), on [P2/AIR-882](https://trello.com/c/FzNjqCGH) and [P3](https://trello.com/c/IHVtVOTJ). Delivered **dormant**: `src/film-prediction-selection.js`; contract in [the planner reference](../../reference/data/film-prediction-selection.md); proof in `tests/film-prediction-selection.mjs`. Existing authority is unchanged: the queue document and `buildPredictionQueue` serve as before and nothing imports the module (asserted).

## What was shown

| Obligation (card acceptance) | Result |
| --- | --- |
| The accepted manifest on every P0 selection scenario, on real SQL | The planner is the adapter of the AIR-810 harness (`compose`, `classify`, `watchedState`, `runScenario`, `queryPlans`) over rows loaded into the real tables. **61 selection cases pass**, none fail: all 17 composition scenarios of the section 6 table (small N, mixed, only recovery, only migration, overlap, no spare slots, lower-category ready work, more than 2 hot recovery candidates that are also ordinary-stale, the all-Hot-in-backoff case, the satisfied and expired recovery cases), U1 ranking, the Hot order against the order of `buildPredictionQueue`, rejected prefix, new Hot work after a run, no artificial stop (5,000 Films, 100 taken), the production-shaped catalog (13,629 Films, same shape as the AIR-712 proxy), outage, all 24 eligibility cases, the 8 watched cases, the no-false-negative predicate over 3,000 Films, the three delivered target scenarios and the named query plans. Besides the harness: seeded catalogs of 3,000 Films give the oracle's manifest for N = 1, 2, 5, 37, 100 and 250 |
| Known, missing, unavailable and LID-only | Eligibility cases: rated-only, retained, Diary-only and Film with no rating, show or prediction are selected by category; documentary, concert, lid-only (gate closed), retired and model-input-unavailable Films are not ready and consume no retry attempt; with the lid-only gate hypothetically open the Film is ready. A planner built with the `admission` provider only (no hot, membership, watched, start, recovery or basis facts) still selects every ready Film in the degraded order |
| Unknown watched, U1 | Only explicit evidence is `true` or `false` (`watchedStateOf`); the 8 watched cases and the U1 scenario pass: proven false, then unknown, then proven true, after Hot and Watchlist; an outage leaves every non-Hot non-member Film unknown in the common order with no work lost |
| 36 hours last-completed availability | The Hot facts are the `hot` provider relation of the Availability gate (X3); the planner consumes its `rank`, `expires_in_ms`, `available` and `earliest_start_ms` and applies the exact accepted order. The 36 hour carry is the provider's contract (ADR 0154) and is **not** reimplemented or proven here |
| Material vs display edits | A changed current digest selects a clean Film with no EPG fact; a display-only edit (title) creates no work; a clean Film is excluded by the SQL predicate (`possibly` false); a legacy version with no basis stays `possibly` but is not work (B1) |
| Retries and hold | Backoff (`retry_at` in the future) and exhaustion (ten attempts, nine is not exhausted) exclude only that Film; a ready lower-category Film is taken (Q1) |
| Starvation | 600 rejected predecessors then 20 ready Films: all 20 selected, `exhausted`; measured **8 statements, 620 rows returned, 7 pages, 600 rejected** (reported, not capped). The verdict memo was **not** needed to make progress and is not created |
| Equal keys and keyset restart | 9 Films with identical keys, page sizes 1, 2, 3 and 9: every Film exactly once in `film.id` order; `select` with a page of 2 crosses boundaries without loss or repetition. Five consecutive calls with a settle between them each give the oracle's manifest with no duplicate |
| Typed endings | `filled` reports `unclassifiedTail` and does not scan the tail (2,000 Films, N = 100); `exhausted` on an empty frontier; `resource_limited` from a real statement allowance (the protected recovery is read, the ordinary traversal is not, and the recovery share is not widened); `unknown` from a failed read |
| Bounds and query plans | `EXPLAIN QUERY PLAN` of the four named statements: every Predictions-owned fact (pointer, version, current generation, retry, staged row, stored basis) and every provider is a keyed `SEARCH`; no scan of a Predictions-owned table. The driver is a scan of the owning domain's admitted set and the page is ordered with a temporary B-tree: the statement bounds what is **returned and decoded** (one page of at most `pageSize` rows), not what D1 reads (see the limits) |
| Offline diagnostic differences | `diagnosticDifferences(manifest, queue)` reports `onlyPlanner`, `onlyQueue` and `orderDiffers` with `oracle: false`; the queue is a diagnostic input, never the oracle |
| Dormant and read-only | Every statement of `select`, `inspect` and `diagnostics` is a read and every table is identical before and after; the module has no write statement and no R2 or network call; no file of `src/` or `scripts/` imports it |

## Independent review round 1 (HOLD, five P1), addressed offline

| Finding | Change and proof (`tests/film-prediction-selection.mjs`, blocks 11 to 15) |
| --- | --- |
| P1.1 freshness inputs omitted | The frontier now reads both basis owners (version and current fingerprint generation), checks `basis_version` on both sides, compares the version's and the current generation's schema and prompt versions and an optional stored profile version, and exposes all of them to `verdictOf`. Real-schema cases: a generation-only basis change, a version basis change, a fingerprint-prompt-only migration (compatible no-op, stale classified migration), a stored profile version, an unknown stored or current basis version, and the clean no-op |
| P1.2 unknown verdict became refresh | `unknown` verdict, missing entry, missing migration class (missing work included) and no `verdictOf` end `unknown` at that Film in `select` and `inspect`; proven independent refresh reasons are preserved; recovery order uses the same classification. Cases: unknown on a higher category, partial maps, absent residual, and R=2 recovery with no fallback descent |
| P1.3 completeness and cardinality | A read needs a successful result with an array of rows; every provider is one row per Film (window count in the statement, enforced in `select`, `inspect` and `diagnostics`); a Film cannot be claimed twice in a traversal. Cases: six malformed D1 results, a provider returning duplicate rows, a key that moves between pages |
| P1.4 bounded traversal | Held and skipped migration Films are bounded by the manifest size and the drop is reported; a migration-only group of 400 is measured (N = 1: 5 statements, 400 examined, 1 held; N = 5: 6 statements, 400 examined, 5 held, 2 skipped) and equals the oracle. The scan of the admitted set and the temporary B-tree per page remain and are documented with the smallest justified change in the planner reference |
| P1.5 diagnostics age | Age uses the typed need-arose fact (admission for a missing prediction, `need` provider for a proven refresh), reports unknown where not proven and keeps the exact work apart from the unclassified upper bound. Cases: a Film admitted 1,000 days ago and stale for an hour, a compatible older predecessor, and a missing `need` fact |

Five mutants of the new logic (unknown treated as refresh, no per-Film uniqueness check, a malformed result read as empty, an unbounded held buffer, the generation basis ignored) are each killed by the new blocks.

## Independent re-review round 2 (HOLD, three residual P1), addressed offline

| Finding | Change and proof (blocks 16 to 19 of `tests/film-prediction-selection.mjs`) |
| --- | --- |
| P1.1 independent active contracts | The context requires `profileHash`, `profileVersion` (integer or explicit `null`), `fingerprintSchemaVersion`, `fingerprintPromptVersion` and `predictionPromptVersion`; the prompts are compared with the generation and the version separately; `verdictOf` receives the target tuple and a per-axis `differs`. Cases: an exact match (the residual is never called), fingerprint-prompt only, prediction-prompt only (the generation is not labelled different), fingerprint schema only, unknown and different profile version, and every missing axis refused |
| P1.5 missing readiness time | A missing input availability time (missing work and refresh alike) and a refresh without `need` are unknown-age; only the backoff is optional; the oldest known age is labelled `oldestAgeIsLowerBound`. Cases: NULL availability for both classes, mixed known and unknown, all unknown, a proven age, and an ended backoff |
| P1.4 memory | `claim()` runs only for retained identities (selected and the needed fallback prefix). A 300-Film, 300-group Hot migration case retains 1, 8 and 60 identities at N = 1, 5 and 40 (bounded by `2 * N`) and equals the oracle |
| P1.4 database work | VM steps measured against catalog size and workload (table in the planner reference). Hot and Watchlist manifests cost the same at 2,000 and 8,000 Films (94,458 and 138,626 steps); Cold manifests grow linearly (1,131,014 to 4,491,014); a 1,500-Film Cold rejected prefix needs 5 admitted-set scans instead of 16. The remaining Cold scan and the migration-only group read are documented with the evaluated alternatives and the two candidate facts for a separate decision |

Four further mutants (the claim of discarded rows, geometric growth removed, the Hot driver replaced by the admitted set, the fingerprint-prompt axis folded into the prediction prompt) are killed by blocks 16 to 19.

## Independent review round 3 (P1.4b: Cold scan beyond the page ceiling), research record

Offline only (SQLite CLI D1 stand-in, VM steps as the proxy, no production probe). A full single pass over Cold was evaluated in a test-only harness (`researchSinglePass` in `tests/film-prediction-selection.mjs`); it is not in the planner. See the reference for the measured table.
Corrections: the single pass classified all 6,020 rows (6,020 residual rows, 4 ranges of up to 2,000) and replayed 20; `peakTopN` is the top-N buffer, not the whole live memory. P0 parity 61/61 for it was shown at `9b905bd`; its divergent fault behaviour
(statement allowance, late range or verdict failure) is kept as a regression. The index-order walk on `(discovered_ms DESC, film_id)` was a measured negative within the CTE chain.

## Mutation checks (run by hand)

Each removal makes the test fail: the backoff readiness term, the exhaustion readiness term, the proven-false ranking, the recovery anti-join of the ordinary traversal, the F1 hold of migration Films, the migration share, the basis term of the necessary predicate (a false negative), and the `resource_limited` ending reported as `unknown`. One variant survives and is an **equivalent mutant**: dropping the `ordinaryCounters.frontierEmpty` test before the work-conserving fill changes nothing, because a traversal that stopped early is already routed to its typed ending before that branch; the extra branch that follows it is unreachable defensive code.

## Limits and not claimed

- Offline and dormant conformance only. Nothing was measured on production D1 or at production data volume; the sqlite stand-in's timings are not Cloudflare latency. The cost model (admitted-set probes per page, a temporary B-tree sort, one verdict call per page) is reported, not accepted as sufficient for activation: if production measurement shows it is too slow, an index or the verdict memo needs its own evidence and approval; none is created here and the P0 memo-invalidation scenarios are therefore not delivered.
- The facts of other domains are fixture relations in the test. Concrete production providers (Availability X3, Personal X4, model-input readiness and the current basis X2, admission X1, the recovery re-key P8) are not delivered here, and nothing is activated. With no `basis` provider no Film is proven same, so material staleness is not selected.
- With no `need` provider the age of a proven refresh is unknown; with no `basis` provider every Film stays a candidate. A `verdictOf` is required for any selection (an absent one ends `unknown`).
- The residual verdict `verdictOf` is injected; its production implementation over the ADR 0035 registry belongs to the runner wiring (P6).
- Ordering by `film.id` is binary; the P0 oracle's `localeCompare` agrees on every fixture id (lower case, digits, colon and underscore).
- The runner, submit, comparator, baseline, cutover and every retirement stay with their nodes (P6, P4, P10, P11, P12, P13). AIR-748 and PR #1222 stay held; no production operation was made.

## Round 3 feasibility record (flat per-stream plan over owner facts)

Test blocks 23 and 24 of `tests/film-prediction-selection.mjs` measure flat per-stream statements over fixture owner facts with PROPOSED indexes (no schema applied). Results and the concept brief are in the reference (section "Round 3 feasibility").
Headline numbers (VM steps): pointer-absent early fill 6,712 at 2,000 and at 8,000 Films; 6,000-Film rejected prefix 103,353 (keyset 40,860,778); distinct-start known stream 7,473 flat; one equal-start group 198,216 and 396,216 for 3,000 and 6,000 Films (linear, partial sort of the group);
recovery driver 15,398 at both catalog sizes. Not done: exact P0 ranking of these statements, the merge of the groups, an equal migration-only group beyond `pageCeiling`. The ADR early-stop requirement for Cold is not claimed as met.

Correction: the 103,353-step prefix case excludes pointer-present rows in SQL while the 40,860,778 (keyset) and 6,232,785 (research single pass) cases classify 6,020 residual compatible predictions; they are different workloads, not a speedup. The flat prototypes omit conflict pointers, most freshness axes and recovery exclusion and prove an access path only.
Real owner grounding (reference, "Grounding in the real owner facts"): no single indexed canonical admission-time column exists (`discovery_admission` has none, `film_lid_admission.admitted_at` is unindexed and LID-only, `catalog_enrichment_member (scope, admitted_at)` is indexed per scope), and X3 availability is the 0069 `published_epg_show` rows, not an earliest-start table.
Exact-P0 replacement of the shipped Cold access path remains to be done once the admission-time and ordered-availability contracts are settled.

## Round 3 continuation (Controller answer on the order key)

Order key is `discoveredAt` descending with the `0` fallback (typed unknown in evidence), not `catalog_enrichment_member` or an earliest admission across origins. Test block 25 generates the flat Cold statement from the planner's own predicate text and measures it: a populated partition 37,823 VM steps at both 2,000 and 8,000 Films with one index walk and no co-routine;
an empty partition driven from the admission index 1,216,036 steps at 8,000 Films (walks the admitted set), so tiers 2 and 4 need their own owner relation as the driver. The owner-contract gap note and the missing-fact proposal are in the reference. Not delivered: the lazy partition walk in the planner, exact 61-case P0 parity of it, the F1 boundary across streams and groups beyond `pageCeiling`.

