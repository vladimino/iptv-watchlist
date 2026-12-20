# AIR-912: Personal G3 Stage C catch-up, parity and flip, offline (ADR 0246)

Date: 20 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live freeze, no G2 import, no marker, flag, Task, Access, R2 or legacy-document change. The deliverable is the dormant cutover module (`src/personal-control-cutover.js`, offline CLI `scripts/personal-control-cutover.mjs`, dormant operator `scripts/personal-control-production.mjs`), the I5a rows-form reservation re-point in `src/personal-guards.js`, pending→sealed promotion in `planControlDelta`, their tests and the [runbook](../../runbooks/personal-control-cutover.md). An offline PASS is evidence for planning the L3 freeze/import/flip, **not** a GO and **not** Done. Freeze-plan holdpoints are not skipped.

## Proven (scratch D1 over the real migration chain)

`tests/personal-control-cutover.mjs` builds the G2 control store as raw `ratings_document` rows, plans and packages it, applies the create-only import on scratch SQLite from the **real active migration chain plus the Personal I1+I4+I5b schema** (`tests/personal-control-support.mjs`, Stage A already open, Stage C absent), then plans a later freeze that adds a diary lid, mutates a run/archive, and seals a previously pending intent.

Covered:

- `planControlCutover` refuses a missing generation pin, a boolean synthetic flag, a freeze whose ratings generation disagrees, and a package that is not the baseline plan. Tests pass `SYNTHETIC`; the CLI cannot.
- Catch-up inserts the added diary lid and the promoted sealed chunk (intent/item/receipt). Replay writes nothing. Lost-before-commit classifies `unknown`.
- Parity holds against the later plan. Flip opens Stage C at generation 1, bumps the compat generation, leaves Stage A open at its pinned image, and does not create a Stage B row. A second flip is `already_open`. Catch-up after the flip is `catchup_after_flip`. A held marker is `roll_forward_only`.
- After the flip, `reservationGuardFor(checkId, 'rows')` authorizes a fact write; the document-form reservation fails closed. `documentGuardsCondition` does not attach the C slice fence to the rows form.
- A ratings generation that moved before the flip writes nothing (`ratings_generation_moved`). A B row that was not in the approved image is `other_stage_moved`.
- CLI `plan` emits the same digest as the library; the operator `--print-pins` closure binds `acceptCutover`. Worker `build.mjs` and `src/worker.js` do not import the modules.
- `tests/personal-control-operator-bind.mjs`: unbound `prepare().first()` / `.all()` are absent; the five production reads bind.

`tests/personal-control-import.mjs` now also proves a vanished unsealed intent that is sealed in the later plan is `pending.promoted` and `safeForCatchUp`.

Not proven here: a live production freeze, the L3 G2 import, Time Travel bookmarks, or Stage C flip. Those remain owner-gated holdpoints and are not authorized by this evidence.
