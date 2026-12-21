# AIR-906: Personal G2 Stage B Diary production operator seam, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live freeze, no import, no Stage B flip, no schema apply, no marker, flag, Task, Access, R2 or legacy-document change. The deliverable is the dormant operator `scripts/personal-diary-production.mjs`, its test `tests/personal-diary-production.mjs` and the operator section of the [runbook](../../runbooks/personal-diary-import.md). An offline PASS is evidence for planning the L3 import, **not** a GO and **not** Done.

## What was added

`scripts/personal-diary-production.mjs`: a thin operator over the **existing** pieces, with no second collector, runner or transport. Transport and target pins are the shared `scripts/d1-adapter.mjs` and `scripts/published-epg-production.mjs` (the same adapter the Stage A G2 operator uses). The freeze is `collectFreezeRaw`; the import is `createImportRun`, `classifyChunk` and `verifyImported`, unchanged. Commands: `--print-pins` (offline, `liveExecution: false`), `--status`, `--freeze`, `--import-check`, `--import-apply`.

`--import-apply` is the only write command. It refuses `go_pins_required` unless the command line names the freeze pins, the reviewed file SHA-256 values, `manifestDigest`, `planDigest`, `packageDigest`, freeze id and frozen-at, `at`, chunk size and chunk count. The package is create-only, the cursor chunk is last, and every chunk is read back. A non-empty excluded set refuses. Stage A facts are not written. Stage B is not flipped.

## Proven (scratch D1 over the real migration chain, `tests/personal-diary-production.mjs`)

Two bindings are exercised: an injected scratch binding, and the **real shared adapter** (`createD1Adapter`, no retries) over a fake HTTP endpoint that applies `{batch}` bodies atomically to a scratch D1.

- Default `--print-pins` is offline with `liveExecution: false`. Missing GO pins refuse before any request. A wrong closure pin reaches no endpoint.
- `--import-check` reports `ready` then `applied`. `--import-apply` writes viewings, the removal queue and the cursor last; Personal facts are unchanged; Stage B stays `closed` with `flip_generation` null. Replay writes nothing.
- Stage A not open, Stage B flipped and a held ratings authority refuse with zero viewing writes. An extra viewing after a complete import fails acceptance.
- Over the fake HTTP adapter: success with both bookmarks; a statement refusal is `chunk_failed` and never retried; a committed lost reply is `applied_after_error` and the run stops; a timeout with no visible rows is `chunk_outcome_unknown`. Only the guard, plain `INSERT`s and the seed `UPDATE` of `personal_removal_control` reach the endpoint. No credential appears in a result.
- No `src` module, `build.mjs` or `src/worker.js` references the operator.

## Not proven here

A live production freeze or import, Time Travel behaviour on the real D1 endpoint, and Stage B flip. Those remain owner-gated and are not authorized by this evidence. The fake endpoint models D1's atomic batch and failure modes; it is not production proof.
