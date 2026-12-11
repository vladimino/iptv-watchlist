# AIR-902: Personal G2 Stage A operator seam, offline (ADR 0246)

Date: 11 Dec 2026 (UTC). Scope: **L0 offline only**, the follow-up the Controller allowed after the delivery of PR #1444 (`main` at `c86c0c5`). No production read or write, no live freeze, no import, no schema apply, no marker, flag, Task, Access, R2 or legacy-document change. The operator was never run against production; the only HTTP in the tests is a fake endpoint backed by a scratch D1.

## What was added

`scripts/personal-baseline-production.mjs`: a thin operator over the **existing** pieces, with no second collector, runner or transport. Transport and target pins are the shared `scripts/d1-adapter.mjs` and `scripts/published-epg-production.mjs` (the same adapter, production account and database identity the other operators use, and the one AIR-901's raw Watchlist inventory shares). The freeze is `collectFreezeRaw`; the import is `createImportRun`, `classifyChunk` and `verifyImported`, unchanged. Commands: `--print-pins` (offline), `--status`, `--freeze`, `--import-check`, `--import-apply` (runbook section 2a).

## Proven (scratch D1 over the real migration chain, `tests/personal-baseline-import.mjs` section F)

Revised after the Controller HOLD on head `ba692bc` (four operator-boundary defects). Two bindings are exercised: an injected scratch binding, and the **real shared adapter** (`createD1Adapter`, no retries) over a fake HTTP endpoint that applies `{batch}` bodies atomically to a scratch D1.

| Area | Result |
| --- | --- |
| Executable pins and order of checks | `--print-pins` is offline; `manifestSha256` covers the operator and its import closure. A wrong closure pin, unreadable or inconsistent inputs and an existing output path refuse **before** any credential check, target read or bookmark request (zero requests asserted). |
| Argument contract | Exact shapes only; `--stop-after` is a positive safe integer; freeze needs `--id` and `--at`; apply needs `--receipts`; each refusal exits 2 with no request. Process-level exit codes (usage 2, pin 3, configuration 2) are asserted on the real script. |
| Freeze validity | The raw collection is validated by the accepted assembler before it is called a freeze. Detected drift (`freeze_unstable`), a missing required document and a malformed read all exit 3 with a typed reason; the raw is kept privately as `.rejected` (never overwritten). The valid raw and the rejected raw are `0600`, create-only; the result carries no payload and its `manifestDigest` equals an offline assembly with the same id and instant. Status reads explicit authority columns only (no `SELECT *`). |
| Check verdicts | `ready`, `resumable` and `applied` exit 0; an extra row (`acceptance_failed`), a partial chunk, a conflicting chunk and an applied chunk behind an absent one (`out_of_order`) exit 3 and apply refuses all of them with zero writes. |
| Apply outcome | A bounded prefix is `bounded_partial` (exit 0, not complete); completion requires the whole-package acceptance, and an acceptance that fails after all chunks were written is exit 3 `acceptance_failed` with `committed` writes. |
| Authority | Missing singleton and a not-open ratings authority refuse before any write; a movement between the preflight and the first write is refused by the per-write check (nothing sent); a movement between that check and the atomic batch aborts the batch through the in-batch guard (`chunk_failed`, no rows); a Stage A row appearing after the preflight is refused; a moving ratings **generation** does not stop the run; stage rows and authority are re-read after the run. |
| Receipts and write reporting | One receipt per write attempt, persisted as it occurs (`0600`, no payload). Proven over the fake HTTP adapter path: success; a statement refusal (`chunk_failed`, `writeState: none`, one request, no retry); a committed lost reply (`applied_after_error`, the run stops, `partial`, reconciled by check then continued); an unreadable post-write readback (`chunk_outcome_unknown`, `unknown`); a later failure after a committed prefix (`partial`, receipts `applied, applied, chunk_failed`, after-bookmark read); a missing after-bookmark (`recovery_evidence_incomplete`, exit 3, `committed`, no retry). Only plain `INSERT`s reach the endpoint; no credential appears in a result. |
| Dormancy | No `src` module and not `build.mjs` references the operator. |

The package guard now also requires the legacy ratings authority to be `d1`/`open` inside every atomic batch (the generation is not pinned); the fixture package budget is therefore 21 rows in 4 chunks, at most 9 statements and 3 246 bytes per chunk, 9 568 bytes in total.

## Not proven here

That the real D1 HTTP endpoint answers every read in the shape the strict readback requires, the size and latency of the real freeze and of each chunk request, and Time Travel behaviour: these are measured by the separately approved live read and the L3 GO. `--import-apply` has an exact owner GO requirement (runbook section 5) that does not exist yet. The fake endpoint models D1's atomic batch and failure modes; it is not production proof. Documentation impact: runbook `personal-baseline-import.md` (section 2a, GO envelope), schema contract, this evidence and its index.
