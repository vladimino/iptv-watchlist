# AIR-907: Personal G3 Stage B catch-up, parity and flip, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live freeze, no catch-up, no marker flip, flag, Task, Access, R2 or legacy-document change. The deliverable is the dormant cutover module (`src/personal-diary-cutover.js`, offline CLI `scripts/personal-diary-cutover.mjs`, dormant operator `scripts/personal-diary-cutover-production.mjs`), drain by the pinned ratings generation plus the existing B slice fence, their tests and the [runbook](../../runbooks/personal-diary-cutover.md). An offline PASS is evidence for planning the L3 freeze/catch-up/flip, **not** a GO and **not** Done. Freeze files from AIR-906 were not present on this machine and were not invented.

## Proven (scratch D1 over the real migration chain)

`tests/personal-diary-cutover.mjs` builds the G2 Diary store as planned I4 rows, applies the create-only import on scratch SQLite from the **real active migration chain plus the Personal I1+I4 schema** (`tests/personal-facts-support.mjs`, Stage A already open, Stage B closed and never flipped in the default fixture, and a separate absent-B fixture matching the accepted production image), then plans a later freeze that adds a viewing, promotes a previously pending viewing, adds a removal lookup, mutates a lookup/ref/control/cursor.

Covered:

- `planDiaryCutover` refuses a missing generation pin, a boolean synthetic flag, a freeze whose ratings generation disagrees, and a package that is not the baseline plan. Tests pass `SYNTHETIC`; the CLI cannot.
- Catch-up inserts the added viewing, the promoted viewing and the added lookup, CAS-updates changed rows, and writes the cursor last. Replay writes nothing. Lost-before-commit classifies `unknown`. `personal_fact` count is unchanged.
- Parity holds against the later plan. Flip with a closed B row opens generation 2; flip with an absent B row opens generation 1. Compat generation bumps once. Stage A stays open at its pinned image. Stage C is not created. A Stage C reservation document row is unchanged. A second flip is `already_open`. Catch-up after the flip is `catchup_after_flip`. A held marker is `roll_forward_only`.
- Before the flip, `sliceFenceStatement('B')` passes. After the flip it refuses. `sliceFenceStatement('C')` still passes, so Stage C reservation documents stay under their previous authority.
- A ratings generation that moved before the flip writes nothing (`ratings_generation_moved`). A C row that was not in the approved image is `other_stage_moved`.
- CLI `plan` emits the same digest as the library; the operator `--print-pins` closure binds `acceptCutover`. Worker `build.mjs` and `src/worker.js` do not import the modules.
- `tests/personal-diary-cutover-operator-bind.mjs`: unbound `prepare().first()` / `.all()` are absent; the six production reads bind.

Not proven here: a live production freeze, catch-up, Time Travel bookmarks, Worker I4 routing, or Stage B flip. Those remain owner-gated holdpoints and are not authorized by this evidence. A live flip is held until the Worker route exists, because after the flip the B document writers fail closed and `src/personal-diary.js` is still Node-only.
