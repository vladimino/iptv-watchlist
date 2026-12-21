# AIR-907: G2 catch-up applies vanished imported lookups/refs, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no recapture, catch-up, Stage B flip, import, flag, Task, Access, R2 or D1 mutation.

## Problem

A later freeze can drop an imported removal-queue lookup and its sole ref while adding a later-only lid (live freeze C shape: vanished `23nq` + later-only `wBOq`). Hasher leftover-PK recovery still MATCHES the accepted AIR-906 package. G2 `diaryDeltaFromSides` classified those keys as `removed_since_baseline`, which made `safeForCatchUp` false, so `plan-recovered` threw `delta_blocked` and emitted no `--expect`. `applyCatchUp` INSERTed added rows and CAS-updated overlapping rows; it had no DELETE of vanished imported lookups/refs. Catch-up without a recapture would leave the vanished imported rows in I4, so parity with the later freeze would fail.

Vanished imported **viewings** remain blockers. This delivery does not DELETE history rows.

## Fix (offline)

`diaryDeltaFromSides` treats vanished imported **lookups** and **refs** as applied catch-up, not blockers. `applyCatchUp` fenced-DELETEs `delta.detail.refs.removed` then `lookups.removed` (CAS `rev` on the lookup), then INSERTs added rows and CAS-updates overlapping mutable rows. Replay of an already-absent vanished row writes nothing. `classifyAttempt` accepts `expect: null` as absence. Control, cursor, pending and excluded removals still block.

## Proven

`tests/personal-diary-import.mjs`, `tests/personal-diary-cutover.mjs` and `tests/personal-diary-recovered-cutover.mjs` on scratch D1 over the real migration chain:

- dropping an imported lookup with a sole ref is `safeForCatchUp`; viewing removal still blocks
- G2 and recovered-base catch-up DELETE that lookup and ref, INSERT the later-only lookup, CAS overlapping rows, and prove keyed parity
- replay writes nothing

No production capture, catch-up or flip was run.
