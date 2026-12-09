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

## Independent review round 3 (P1.4b: Cold scan beyond the page ceiling), compared offline

Offline only (SQLite CLI D1 stand-in, VM steps as the proxy, no production probe). Option `traversal: 'single_pass'` added beside the default `keyset`; P0 parity 61/61 under both, including typed unknown, resource_limited and recovery.

| Measurement | keyset | single_pass |
| --- | --- | --- |
| Cold, 6,000 rejected then 20 ready, pageCeiling 2,000: VM steps | 40,860,778 | 6,305,311 |
| fact statements / rows classified (residual rows) | 10 / 6,020 | 7 (4 ranges, up to 2,000 rows) / 6,020 (6,020); 20 replayed |
| retained claimed identities / peak live top-N buffer | 20 / - | 20 / 20 (bound 2 x size + 1, plus one range) |
| Cold-filled manifest, 8,000 Films: VM steps | 4,491,014 | 5,352,706 |

Index-order walk experiment (not delivered): a `(discovered_ms DESC, film_id)` index changed the scan to an index walk but the CTE chain still ended in a TEMP B-TREE (about 580k steps at 3,000 Films), so no early stop.
The decision-ready design (per-class flat statements over owning-domain ordered relations with a bounded merge, its invalidation and write cost) is in the reference. The ADR early-stop requirement for Cold is therefore NOT claimed as met; this round gives a bounded, measured alternative and records the decision needed.

## Mutation checks (run by hand)

Each removal makes the test fail: the backoff readiness term, the exhaustion readiness term, the proven-false ranking, the recovery anti-join of the ordinary traversal, the F1 hold of migration Films, the migration share, the basis term of the necessary predicate (a false negative), and the `resource_limited` ending reported as `unknown`. One variant survives and is an **equivalent mutant**: dropping the `ordinaryCounters.frontierEmpty` test before the work-conserving fill changes nothing, because a traversal that stopped early is already routed to its typed ending before that branch; the extra branch that follows it is unreachable defensive code.

## Limits and not claimed

- Offline and dormant conformance only. Nothing was measured on production D1 or at production data volume; the sqlite stand-in's timings are not Cloudflare latency. The cost model (admitted-set probes per page, a temporary B-tree sort, one verdict call per page) is reported, not accepted as sufficient for activation: if production measurement shows it is too slow, an index or the verdict memo needs its own evidence and approval; none is created here and the P0 memo-invalidation scenarios are therefore not delivered.
- The facts of other domains are fixture relations in the test. Concrete production providers (Availability X3, Personal X4, model-input readiness and the current basis X2, admission X1, the recovery re-key P8) are not delivered here, and nothing is activated. With no `basis` provider no Film is proven same, so material staleness is not selected.
- With no `need` provider the age of a proven refresh is unknown; with no `basis` provider every Film stays a candidate. A `verdictOf` is required for any selection (an absent one ends `unknown`).
- The residual verdict `verdictOf` is injected; its production implementation over the ADR 0035 registry belongs to the runner wiring (P6).
- Ordering by `film.id` is binary; the P0 oracle's `localeCompare` agrees on every fixture id (lower case, digits, colon and underscore).
- The runner, submit, comparator, baseline, cutover and every retirement stay with their nodes (P6, P4, P10, P11, P12, P13). AIR-748 and PR #1222 stay held; no production operation was made.

## Round 3 review follow-up (corrections and divergence)

The earlier "20 rows classified" for `single_pass` was wrong: 6,020 rows were classified, 20 replayed. Counters now measure classified rows, residual rows, ranges, range size and the peak live buffer. `single_pass` is offline research evidence, not an ADR-compliant delivery:
it loses early stop and fault behaviour (statement allowance and late range or verdict failure end `resource_limited` or `unknown` where `keyset` fills; test block 22). The earlier one-pass dismissal in this file is superseded by this measurement.
Still open within AIR-885: the flat per-class plan over owner-maintained ordered facts (known-start and admission-discovered streams), its owner-index and writer/invalidation cost, and the recovery-driver and >pageCeiling migration-only-group plans.
