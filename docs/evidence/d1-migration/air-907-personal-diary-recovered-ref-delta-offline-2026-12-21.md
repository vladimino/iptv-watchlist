# AIR-907: recovered hasher treats incomplete later overlap as G2 delta, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no recapture, catch-up, Stage B flip, import, flag, Task, Access, R2 or D1 mutation.

## Problem

A later freeze used as the recovered-base overlapping-order witness can drop a captured `personal_removal_ref` key and add a later-only key (live freeze C shape: captured 20, overlapping 19). The hasher introduced in the overlapping-order delivery refused that witness as `recovery_ref_order_incomplete`. That is a full-set equality on later `plan.refs`, not the original G2 catch-up.

G2 `planDiaryDelta` / `diaryDeltaFromSides` already classifies extra later keys as added and vanished imported keys as removed. A vanished imported row is `removed_since_baseline` and still makes `safeForCatchUp` false. Accepted [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) does not require hasher full-set equality on later refs; `recovery_ref_order_incomplete` was a hasher fence, not an ADR clause.

Offline on the retained MATCH capture plus freeze C `plan.refs`: overlapping 19 in document order, then the one leftover captured key in PK order, reproduced accepted AIR-906 `packageDigest` `ea73fdf3d85ce157e172fada894a11b18406764798f932323e5e861a28d09532`. The leftover key was the sole ref of a lookup the later freeze no longer lists, so lid-local order is unique. Freeze C as `refOrder` without leftover still refuses on current `main` (`recovery_ref_order_incomplete`).

## Fix (offline hasher)

`orderCapturedRefs` keeps overlapping captured keys in witness document-array order, ignores extra later keys, and appends captured keys missing from the later freeze in PK `(lid, eventKey)` order. Incomplete overlap does not refuse the G2 commitment. A leftover that cannot reconstruct the original document-array order of a ≥2-ref lid is `recovery_commitment_mismatch` against the accepted pin. G2 delta still blocks catch-up on `removed_since_baseline`.

## Proven

`tests/personal-diary-recovered-cutover.mjs` on scratch D1 over the real migration chain:

- extra later keys in the witness (including `nextPlan.refs`) are ignored and the package digest of the imported rows matches
- a captured key missing from the later freeze stays in the recovered baseline (PK-appended leftover); the code is not `recovery_ref_order_incomplete`
- dropping a non-last document-order ref of a ≥2-ref lid is `recovery_commitment_mismatch`

No production capture, catch-up or flip was run.
