# AIR-907: recovered-base hasher uses freeze overlapping document order, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live capture, catch-up, Stage B flip, import, flag, Task, Access, R2 or D1 mutation.

## Problem

A live SELECT-only capture of the imported I4 rows (counts 82 / 16 / 20 / 1 / 1, `recovery_row_moved` did not fire) computed packageDigest `54c77b1362f33ef8b64663b73bdd42e122af9753bda9b1fe4058e2d1311d51ae` against accepted AIR-906 `ea73fdf3d85ce157e172fada894a11b18406764798f932323e5e861a28d09532`. Accounting matched (6 chunks, 120 rows). Pending/excluded keys are not in `packageDigest`. Reordering the same captured ref **values** into freeze B’s overlapping document-array order reproduced the accepted digest; only chunk 3 (`removal_lookups`) changed.

Cause: `recoverDiaryCommitment` packaged `personal_removal_ref` in primary-key order (`lid`, `event_key`). The planner (`planLookup`) keeps each lookup’s document array, then `importSections` groups by lid. I4 has no document-order column. A scratch fixture with at most one ref per lookup could not see the mismatch.

## Fix (offline hasher)

`recoverDiaryCommitment(readback, pins, {refOrder})` reorders captured ref values into the overlapping `{lid, eventKey}` sequence of a later freeze. Extra later keys are ignored. Two or more refs on one lid without a witness is `recovery_ref_order_required`. Explicit primary-key order is `recovery_commitment_mismatch` against the accepted pin. The recovered cutover passes `nextPlan.refs` as that witness. Captured row values are unchanged.

A later hasher revision treats captured keys missing from the later freeze as leftover baseline rows for G2 delta rather than `recovery_ref_order_incomplete`; see [AIR-907 recovered hasher incomplete overlap as delta](air-907-personal-diary-recovered-ref-delta-offline-2026-12-21.md).

## Proven

`tests/personal-diary-recovered-cutover.mjs` on scratch D1 over the real migration chain:

- one lookup with ≥2 refs whose document array order is not `event_key` sort
- `recoverFromCapture` without a witness → `recovery_ref_order_required`
- the same capture with PK-sorted `{lid, eventKey}` → `recovery_commitment_mismatch`
- the same capture with document order (and with an extra later key in the witness) → package digest of the imported rows

No production capture, catch-up or flip was run. The accepted pin `ea73fdf3d85ce157e172fada894a11b18406764798f932323e5e861a28d09532` is not recomputed against live I4 in this delivery.
