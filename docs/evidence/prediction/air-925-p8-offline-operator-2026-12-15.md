# AIR-925 — Predictions P8 offline operator

| | |
| --- | --- |
| Date | 15 Dec 2026, offline. Documentation correction and fixture-cost measurement: 19 Dec 2026. |
| Scope | Dormant `src/prediction-shadow-operator.js` on the real migration chain (including 0064, 0068 and 0075) with a legacy-writer-shaped fixture of two Films. No production read or write, no ENABLE, no corpus read, no flag, no Scheduled Task. |
| Proof | `tests/prediction-shadow-operator.mjs` |

## What was shown

- A dry review of both Films binds one operation and writes nothing. It does not mint a baseline receipt. The same pin reproduces the binding. A mapping reader that returns another digest returns `mapping_moved` and writes nothing. Reviewed counts of that fixture: `films` 2, `inventoried` 4, `recorded` 4, `unaccounted` 0, `fenced` 0, `unavailable` 0.
- `maxPages: 1` with `pageKeys: 1` returns a holdpoint and no receipt. Resuming that checkpoint finishes the review at the same operation digest.
- An operation whose limits differ from that review returns `snapshot_moved` before any shadow row or ack row.
- A read-only review checkpoint passed as an import resume returns `checkpoint_kind` and writes nothing.
- Import of the reviewed operation with the same page budget writes one Film and returns an import checkpoint, with no ack. The resume writes the second Film. The receipt is minted only when that write pass matches the reviewed manifest and both Films read back as present pointers.
- A second cycle with the same operation and the snapshot artifact replays: no new version row, the same ack row.
- A fingerprint journal event whose evidence invalidates a generation hash present in that artifact is applied and acknowledged. An event for a Film absent from the artifact stops `change_unproven` and leaves the ack.
- `fingerprint`, `pointer`, `lineage`, `retry_or_hold` and `recovery_intent` are `applied`. A `recovery_intent` event whose authoritative cohort is missing stops `change_unproven` and leaves the ack. Only `deletion` stops `unresolved_family`. `stage` stops `outside_scope`. In each stop the ack stays at the activation point.
- Recovery records are proven in place against the existing 0024 family. The import writes nothing into that family. A recovery-only Film is an empty-holder baseline member.
- Nothing in `src/` except the operator, and nothing in `build.mjs`, imports the module.

## Measured fixture costs

Measured on 19 Dec 2026 from the same two-Film fixture as `tests/prediction-shadow-operator.mjs`, by calling `runOfflineCycle` on injected sqlite handles. These are fixture measurements, not production accounting, not a cap and not a live corpus dry-run.

| Pass | Loader `work` | Import `costs` | Consume `report` |
| --- | --- | --- | --- |
| Dry review of both Films | 19 statements, 3 976 SQL bytes, 4 object reads, 4 604 object bytes; pin scan 6 statements / 8 rows; peak 2 302 bytes, 2 objects, 4 page rows, 3 668 page SQL bytes | none | none |
| Review holdpoint, `maxPages: 1`, `pageKeys: 1` | 11 statements, 1 989 SQL bytes, 2 object reads, 2 302 object bytes; pin scan 3 / 4; peak 2 302 bytes, 2 objects, 2 page rows, 1 836 page SQL bytes | none | none |
| Import holdpoint of the first Film | 11 statements, 1 989 SQL bytes, 2 object reads, 2 302 object bytes | planned 1, committed 1, replay 0, refused 0, 12 statements, 8 775 bytes, 20 reads, 15 read bytes | none |
| Resume of that import, then initial ack | 19 statements, 2 110 SQL bytes, 2 object reads, 2 302 object bytes | planned 1, committed 1, replay 0, refused 0, 12 statements, 8 775 bytes, 20 reads, 15 read bytes | `readPages` 1, `rowsRead` 0, `bytesRead` 0, `appliedBatches` 0, `ackStatements` 7, `reads` 31 |
| One-pass import of both Films, then initial ack | 19 statements, 3 976 SQL bytes, 4 object reads, 4 604 object bytes | planned 2, committed 2, replay 0, refused 0, 24 statements, 17 550 bytes, 40 reads, 30 read bytes | `readPages` 1, `rowsRead` 0, `bytesRead` 0, `appliedBatches` 0, `ackStatements` 7, `reads` 31 |
| Replay of the same operation and artifact | 19 statements, 3 976 SQL bytes, 4 object reads, 4 604 object bytes | planned 2, committed 0, replay 2, refused 0, 0 statements, 0 bytes, 40 reads, 11 626 read bytes | `readPages` 1, `ackStatements` 0, `reads` 31 |
| Fingerprint invalidation catch-up | 19 statements, 3 976 SQL bytes, 4 object reads, 4 604 object bytes | none | `readPages` 2, `rowsRead` 2, `bytesRead` 438, `appliedBatches` 1, `applyStatements` 12, `ackStatements` 3, `reads` 49 |

The operator returns import `costs` as `planned`, `committed`, `replay`, `refused`, `statements`, `bytes`, `reads` and `readBytes`, plus loader `work`. Catch-up pages, rows, bytes and statements are `consume.report`.

## Known limits

- A→B→A, where a displaced version wins again, is proven at the import level. The journal never removes lineage, so that path is not demonstrated by a journal-only fixture.
- The genuine null-historical-key journal event is exercised with a producer-shaped event over the staged schema, because the current producer still writes a historical `film_id`.
- Schema candidates remain staged and unnumbered: `migrations/staged/film-prediction-reconciliation-decision.sql`, `migrations/staged/prediction-recovery-canonical-owner.sql`, `migrations/staged/prediction-shadow-artifact-witness.sql`. Apply is a separate gate.
- Only `deletion` stays unresolved. A pointer removal is not composed.

## What this is not

Not a corpus dry-run, not a live binding, not ENABLE, not a shadow write against production, and not the completion of P8. Those belong to AIR-926. The counts and costs above are the two-Film fixture, not production accounting. Live preflight still required before any live dry-run or shadow write: the live control row, both markers, the three stream counters and the journal high-water; ENABLE (L2) and its read-back; a dry-run of the real corpus whose counts are reviewed before the shadow-write GO; an exact binding of that reviewed dry-run. An offline manifest, receipt, count or cost is not that binding.

## Amendment 1 delivery (offline, 15 December 2026)

Tests (offline, injected sqlite handles, no production read or write): `tests/film-prediction-import.mjs` (4b: A to B to A, repeated displacement, replay, true conflict, append-only decision log; 6: recovery coverage in place, fenced alias, moved forward; 6b: staged canonical-owner schema), `tests/film-prediction-repository.mjs` (query plans of the new keyed reads over both staged schemas), `tests/prediction-shadow-operator.mjs` (journal-proven same-occurrence conflict, new stronger occurrence with pointer and lineage rotation, a Film admitted after the baseline, a missing rotation, a tampered object, replay). Staged, unnumbered schema candidates: `migrations/staged/film-prediction-reconciliation-decision.sql`, `migrations/staged/prediction-recovery-canonical-owner.sql`. Not done here: the separate producer repair PR (retry records, recovery intent, cohort and revision evidence), production apply of either candidate, ENABLE and any live operation.

## Update 2026-12-16 (Controller delta review of b8f60a9a)

Offline fixtures only; no production read or write, no flag, Task, migration number or apply.

- Recovery baseline composition: loader pages on the canonical id; a canonical-only intent (no historical key), a cohort-only cohort and a historical intent are composed from the pinned complete inventory; a recovery-only Film is an empty-holder baseline member with a witness row and no invented prediction.
- Recovery journal consumer with the real #1632 producer: confirm, a second still-active cohort outside the touched group, cancel, replay, cohort-only group (bound to the ack by `recoveryWitnessStatements`), an unjournaled revision move (never acknowledged) and a journaled cohort the family lacks (never acknowledged).
- Lifecycle legality in `recoveryCoverage`: only legal forward transitions at a strictly newer stored revision are `moved_forward`; reversed lifecycle, changed `closed_at`, or a same-revision move is `recovery_lifecycle_conflict`.
- Durable prefix digest now includes reconciliation observation and G5 decision rows; the witness seed is exact (partial seed completed, extra or drifted rows refused); omitted baseline holders are restored from the pinned retained source and verified.
- G5-A through the operator: repeated displacement A, B, C; with the decision history a lineage row is the immutable first statement and a later relation is an appended decision. A displaced version winning again is proven at the import level only.

## Update 2026-12-16 (Controller delta review of 7f9e2d74)

- Baseline enforcement: `recoveryBaselineProof` runs before any import (revision, exact cohort and intent membership, immutable columns, cohort-only cohorts); each Film's plan must be `covered_in_place`, `moved_forward` or `none_proven`; an absence proof fails on an unexpected active intent. Negative end-to-end fixtures (missing cohort-only cohort, mismatched destination intent, missing canonical-only intent, unexpected active intent) assert no receipt and no acknowledgement; the canonical-only positive fixture is preserved.
- Journal witness: exact observed revision, every observed cohort/intent row in every column and the observed active count per touched Film are bound to the acknowledgement batch; a real cancellation executed between the coverage read and the ack batch rolls the batch back; real producer settle then cancel covers zero-active cancellation of a still-active cohort; the journal consumer no longer accepts a stored lifecycle ahead of the journal.
- Partial witness seed interrupted after its first row is completed on restart; the replay assertion now compares the saved prior acknowledgement.

## Update 2026-12-16 (Controller delta review of 1443298a)

Baseline-to-initial-ack binding: the baseline proof requires the exact pinned revision, the fresh import result's recovery status is re-checked, the final inventory is re-proven before the receipt, and `recoveryRevisionFence` is composed into the initial acknowledgement transaction. Focused regression: a cohort-only cohort inserted after the proof and before the initial ack leaves no acknowledgement; a destination ahead of the pinned baseline is refused; a new snapshot pinned at the new revision is acknowledged.

## Update 2026-12-19 (documentation correction)

The opening sections now match the merged operator: `retry_or_hold` and `recovery_intent` are applied; only `deletion` stays unresolved. The 15 Dec "What was shown" and "What this is not" sentences that still described those families as deferred or `unresolved_family` are superseded by this correction. Producer repairs #1631 and #1632 are delivered; the later 16 Dec updates already describe the recovery and retry cycle. Fixture costs above were measured from the existing offline operator test. No ENABLE, no production read or write, no migration number or apply. AIR-926 still owns the live preflight.
