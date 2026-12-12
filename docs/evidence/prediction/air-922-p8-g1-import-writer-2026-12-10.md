# AIR-922 Predictions P8/G1: guarded historical import writer (dormant), 2026-12-10

- **Scope.** Offline only. No production read or write, no migration number or apply, no ENABLE, no live corpus, no backfill, no model, no retry. The writer has no runtime caller.
- **Delivered.** `planHistoricalImport`, `importHistorical`, `composeImportPlans` in `src/film-prediction-repository.js`; contract in [the repository reference](../../reference/data/film-prediction-repository.md).
- **Verification.** `tests/film-prediction-import.mjs` over the migrated sqlite D1 stand-in on the real 0064/0068 chain: decision to rows, replay and immutability, lineage, conflict and pointer transitions, fail-closed refusals, atomic rollback with a concurrent writer and a failing last statement, retry and hold, recovery mapping, exact fences, statement and byte accounting, composition with the P8 acknowledgement in one batch, dormancy. `tests/film-prediction-repository.mjs` gained plan evidence for the six new indexed reads.
- **Findings.** G4: recovery intent and revision records have no relational home in 0064 (mapped and reported only). Reconciliation rows are immutable, so a changed later decision is reported (`decisionChanged`) rather than rewritten.
- **Not proven.** No production conformance, no real corpus, no timing; the loader (G3) and the ack home (G2) are separate deliveries; production import remains the AIR-926 scoped L3 operation.

## Review round 1 (Controller HOLD on head 9ad32d5): what changed

- **Identity.** One whole-body fingerprint identity shared by P4 and the writer, the same one the legacy `writeFingerprint` hashes (inline evidence and `filmId` included); no stripping, no dual-hash fallback. The decision is bound to the facts (record source, binding, outcome, prompt, timestamps), and the body `filmId` is checked against the pinned spelling set. Fixtures now carry a real-writer-shaped body.
- **Fencing.** The plan needs the activation bit ON and the exact P8 operation pin; the batch carries the exact operation guard. Replays compose to guards (owner, pointer, retry state) behind one shared fence; every plan is validated; the statement limit applies on the plan and composition path.
- **Incremental.** The relied-on generation honours a stored invalidation and is guarded against a concurrent one; an unproven decision over an existing pointer is a typed hold (`pointer_no_longer_proven`).
- **Control state.** Recovery records are validated and returned as `deferred_not_applied` (G4 blocker); the legacy numeric `retryAt` is converted and a journal descriptor is refused.
- **Bounded reads.** Keyed reconciliation read, actual rows and bytes accounted, typed stop when a binding does not fit one statement.
- **Open (explicit blockers, not delivered parity).** G4 (recovery family application) and G5 (immutable reconciliation observations, lineage-to-winner re-promotion), see [the P8 contract](../../reference/data/prediction-shadow-backfill.md). The G3 loader and G2 ack are not modified here.

## Delivery evidence (tested commit)

- Tested commit `f56b0398863f5335755030b926708ffdcbb395d4`, tree `f44f295008a62f0c74daedbb79f47b2244c963fa` (this evidence file is added afterwards in a docs-only commit).
- `npm run test:all` on that tree: core suite 842 of 842 files passed (wall 679.8 s); `npm run build` passed.
- Non-functional suite: `canonical-producer-driver-mutation.mjs` and `canonical-producer-driver-mutation-b.mjs` timed out at the 300 s per-file limit in both local runs; neither references the repository, reconciler or import writer. The pre-push hook then ran both suites with a 1800 s per-file limit; the nightly set is not a deploy gate. The timeout cause was not isolated further (no run of those files on a clean `main` in this session).


## Review round 2 (Controller HOLD on head b20e597): what changed

See the "review round 2 contract" in [the repository reference](../../reference/data/film-prediction-repository.md#historical-import-writer-review-round-2-contract-air-922-g1). The round-1 global whole-body change to P4 was reverted: P4 keeps its accepted `features_only` identity and gains a declared `whole_body` scheme; the writer requires a declared scheme and separate evidence integrity, an independent recomputed decision, the operation pin and digest, blocked plans, guarded replays and the independent current generation. Open: G3 source digest/`legacyRecord`, G4, G5 design, and the budget items listed there.

Targeted verification on the working tree: `film-prediction-import`, `film-prediction-repository`, `film-prediction-reconciler`, `prediction-shadow-backfill` and `test-classification` all pass. The same-tree `test:all` report (SHA, tree, counts, timeouts) is recorded in the PR comment for the final head.

## Review round 3 (Controller HOLD on head 762aa3d): what changed

The Controller asked for the shared G1/G3 identity contract, a verified operation binding, a separate current occurrence, bounded reads and honest recovery/retry/budget evidence. See [the repository reference](../../reference/data/film-prediction-repository.md#historical-import-writer-review-contract-air-922-g1-rounds-2-and-3). Summary: the `hashScheme` enum is gone, replaced by AIR-923's `identity` (`legacy_full_body` | `separated_evidence`) with the helper text identical to the merged loader's; the writer requires the loader's disposition (`importable`, basis, evidence kind, source key and body digest); the operation is verified by the P8 module's pure `verifyOperation`, the SQL pin is derived from its token and `composeImportPlans` is bound to the operation supplied to the acknowledgement (and its write allowance); the pointer's current generation is modelled separately and repaired in the same guarded batch, with exact observed-state guards; recovery is validated against all 0024 columns with evidence-only statuses and `claimable:false`; the loader's retry descriptor is adapted; reads return headers with a measured, enforced envelope (a 72 KB multibyte history reads a few KB; query plans asserted). `tests/film-prediction-import-loader.mjs` proves real loader output through P4 into the writer. The G5 comparison is the separate [AIR-925 input](air-925-g5-reconciliation-observation-comparison-2026-12-11.md).

Full same-tree test evidence for the corrected head is recorded in the PR comment (commands, exit codes, counts).

## Review round 4 (Controller HOLD on head 06f3d63): what changed

- **P1.3c:** the independent current is bound to the verified source facts (the loader's `observed_current` of a holder carrying the chosen version); `currentOccurrence` only confirms it. Added tests: a journal-proven bound occurrence with a newer observed current (positive, bound event preserved, replay), a historical-only nomination (refused), proven absence against a proven current (refused), journal-only history (no current adopted), and an unknown id. A conflict (or any present) pointer whose retained current is invalidated in the same batch is cleared under the exact CAS, for both an `unresolvable` and an `unproven` decision, with replay; a mutation check confirmed the test fails without the repair.
- **P1.4c / P1.2c:** the recovery `sourceScope` must equal the verified operation token's `source.inventoryDigest`; a different digest or a withdrawn mapping is typed `unavailable`. The real loader fixture now builds its P8 operation from the loader's own `sourcePinOf` digest and asserts the same-digest, mismatched-digest and withdrawn cases.
- **Documented limitation:** the returned-byte envelope is measured after materialization for some projections; G4 meters the whole operation.
- Not changed: accepted bounds, `claimable: false`, the blocked-plan / `lineage_conflict` boundary, G4 application and the G5 decision (AIR-925).

## Review round 5 (Controller HOLD on head a6287fc): what changed

- **P1.2d:** the writer seam now requires the G3 source pin (`sourcePinOf`) as `sourceObservation` and as `provider.sourcePin`, both equal to the verified P8 token's `source` before anything is planned; `provider.recompute` receives that pin. New negative tests, including the real-loader case: a valid operation B (the loader's pin under another canonical mapping, and under another comparison context) with the holders, spellings and decision of observation A and no recovery is refused, plans no statements and writes nothing; the positive and the recovery-scope cases are kept.
- **Cleanup:** removed the contradictory old `Current occurrence` paragraph and the stale comment in the repository; the two-observed-currents test now builds a genuine chosen-version case (two holders of the identical chosen version, each with its own live current) and asserts `current_occurrence_ambiguous`.
- Not changed: no second resolver, signature, schema, production provider, closure receipt or G4 implementation.
