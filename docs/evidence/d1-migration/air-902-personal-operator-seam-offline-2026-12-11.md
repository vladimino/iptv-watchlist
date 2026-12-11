# AIR-902: Personal G2 Stage A operator seam, offline (ADR 0246)

Date: 11 Dec 2026 (UTC). Scope: **L0 offline only**, the follow-up the Controller allowed after the delivery of PR #1444 (`main` at `c86c0c5`). No production read or write, no live freeze, no import, no schema apply, no marker, flag, Task, Access, R2 or legacy-document change. The operator was never run against production; the only HTTP in the tests is a fake endpoint backed by a scratch D1.

## What was added

`scripts/personal-baseline-production.mjs`: a thin operator over the **existing** pieces, with no second collector, runner or transport. Transport and target pins are the shared `scripts/d1-adapter.mjs` and `scripts/published-epg-production.mjs` (the same adapter, production account and database identity the other operators use, and the one AIR-901's raw Watchlist inventory shares). The freeze is `collectFreezeRaw`; the import is `createImportRun`, `classifyChunk` and `verifyImported`, unchanged. Commands: `--print-pins` (offline), `--status`, `--freeze`, `--import-check`, `--import-apply` (runbook section 2a).

## Proven (scratch D1 over the real migration chain, `tests/personal-baseline-import.mjs` section F)

| Area | Result |
| --- | --- |
| Executable pins | `--print-pins` is offline; its `manifestSha256` covers the operator and the transitive closure of its relative imports (adapter, production binding, both Personal modules, the planner). Any other value refuses `pin_mismatch` before a read or write. |
| Argument contract | Exact shapes only: unknown, repeated, missing, misplaced options, a wrong `--confirm`, a short digest and `--stop-after 0` all refuse with exit 2 and no request. |
| Read-only enforcement | The read-only binding refuses every non-`SELECT`, a multi-statement text and every batch that is not made of `SELECT`s; a read answer without a result array is `unknown_state`, never an empty table. `--freeze` sends no write batch and creates its output with `wx` (`out_exists` otherwise). |
| Freeze to package | Freeze over the scratch store, assemble, plan and package offline, then run the package: the plan is regenerated from the bundle; a package of another digest, or a bundle whose whole-manifest digest differs from the package's, refuses before any write. |
| Preconditions | Schema below 73 refuses `schema_not_ready`; a Stage A row that is not `closed` and never flipped refuses `stage_not_closed`; zero rows written in both cases. |
| Bounded, resumable apply | `--stop-after 1` writes exactly one chunk; `--import-check` then reports 1 applied and the rest absent; the next apply preflights the whole package, reports the first chunk `already_applied`, completes, and the final acceptance is complete with no extra rows and floor parity read over every page. `personal_stage` stays empty, the legacy ratings generation is unchanged. A replay reports every chunk `already_applied`. |
| Lost reply | A write whose reply is lost is attempted once, reported `writeState: unknown`, `retry: false`, reason `chunk_failed`; nothing is retried and no row is written. |
| Production path | Over a fake HTTP endpoint: a database whose identity differs stops after the identity read (`target_identity_mismatch`); an account other than production stops before any request (`account_mismatch`); only `SELECT` statements reach the endpoint; no credential appears in a result. |
| Dormancy | No `src` module and not `build.mjs` references the operator. |

## Not proven here

That the real D1 HTTP endpoint answers every read in the shape the strict readback requires, the size and latency of the real freeze and of each chunk request, and Time Travel behaviour: these are measured by the separately approved live read and the L3 GO. `--import-apply` has an exact owner GO requirement (runbook section 5) that does not exist yet. Documentation impact: runbook `personal-baseline-import.md` (section 2a, GO envelope), schema contract, this evidence and its index.
