# AIR-881: first Discovery chunk of a new generation, diagnostics (no cause established)

8 December 2026 (UTC). L0 only: Workers Logs read, one read-only D1 `SELECT`, offline tests. No chunk, sync, TMDB, retry, lease reset, rollover, flag, Task, migration or D1/R2 write. This file records observations and a corrected measurement model. **It does not explain either first-chunk failure.**

## Resource model (corrects the first version of this file)

Three different quantities were conflated and must stay apart:

| Quantity | Meaning | Where it is counted |
| --- | --- | --- |
| prepared statements (`prepares`, logged as `statements`) | `prepare()` calls, executed alone or inside a batch | the Workflow meter that drives the 6,000-statement handover ([ADR 0094](../../adr/0094-discovery-workflow-invocation-budget.md)) |
| executed standalone requests (`requests`) | `first`, `all`, `run`, `raw`, `exec` | new in this change |
| batch calls (`batches`) | `batch()` calls | the Workflow meter |

Cloudflare counts a `db.batch()` as **one** query against the 1,000 D1 queries per invocation limit ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/#batch-limits)), so queries = `requests` + `batches`. A prepare count above 1,000 therefore does **not** show that the limit was exceeded; [ADR 0250](../../adr/0250-interrupted-recovery-prior-settled-proof-and-held-reevaluation.md) records ordinary chunks of about 2,450 prepares. The figures 512 and 1,000 in the card are not established provider limits for these steps and are used here only as labelled, illustrative divisors.

## Observations (UTC, Worker `iptv`, `discovery_workflow_step_failed`)

| Chunk | Time | Logged phase | Cause class | Prepares | Batches |
| --- | --- | --- | --- | --- | --- |
| first, `chunk-9-1` | 16:20:16Z | `preflight` | `limit_exceeded` (broad regex: `too many`, `exceed` or `limit`) | 552 | 11 |
| second, `chunk-19-1` | 16:21:50Z | `preflight` | `limit_exceeded` | 1,149 (instance 1,278) | 23 |

`phase=preflight` is the phase open when the error left the chunk. It covers three operations (selection, the whole-catalog read, hydration, `src/discovery.js` preflight block); one SQL statement can fail a response, bind, SQL-size or runtime limit independently of earlier prepares. The standalone request count of these two failures was not logged, so the D1 queries of the invocation are **unknown**, and so is the failing operation. Both failures remain unexplained.

## Diagnostic (c): replay backlog of the published run (read-only D1, 22:46Z)

Published run `11bfd05f-…`: 582 Discovery slots assigned, 9,203 verified current observations, 17,990 verified slots (an upper bound of what replay can assign). The new generation starts with almost nothing assigned, so its first chunks replay from the start (`sameRun=false`, no resting lap). The replay slice is limited by time (`PAGED_REPLAY_BUDGET_MS`=10 s), not by D1 queries or prepares.

## Diagnostic (b): offline measurements

1. **Legacy baseline** (`tests/discovery-replay-statement-cost.mjs`): migrations 0001-0011 only, no source-ref setting or binding, replay alone. One page of 96 observations = 251 prepares in 6 batches, 224 slots. This is a labelled baseline, **not** the deployed shape and not a production cost attribution. Its extrapolation (about 20,000 prepares for the 17,990-slot backlog) is hypothetical arithmetic on prepares.
2. **Deployed shape** (`tests/discovery-active-replay-cost.mjs`): the full current numbered migration chain (0001 through the latest, 0069 included, applied in order with the Film/Person authority opened before 0069 as in `tests/availability-binding-discovery.mjs`), `AVAILABILITY_SOURCE_REFS=on`, binding module. Executed counts come from the stand-in: standalone requests, batch calls and batched statements, kept apart. The test asserts invariants and progress, not throughput.
   - **Replay** (120 observations, 480 slots, high fanout of 6 and 2): a lap of 2 pages = 79 requests + 14 batches (93 D1 queries) holding 508 batched statements (587 prepares). A second lap over committed slots = 6 requests, 0 batches, 0 writes. A batch never exceeds the statement cap (40).
   - **Binder, empty baseline** (every row already bound): 8 requests, 0 batches, 0 writes; this is an empty scan, not the late-attachment path.
   - **Binder, representative cohort** (80 unbound resolvable rows A, 40 already bound B, 40 unbound unresolvable C; the unbound state is a direct fixture of stored rows with typed references and no canonical Film, because replay itself binds or skips): a first page that commits = 37 requests + 1 batch (18 batched statements) and writes 32 rows with a restart cursor; resuming from that cursor to the end of the lap = 48 requests + 2 batches (28 batched statements) and 48 more rows. Every resolvable row is written exactly once across the restart (80 in total), the unresolvable rows stay unbound, the bound rows are untouched, no Film is created, and a second full lap = 25 requests, 0 batches, 0 writes.
   - **Preflight selection**: 13 requests, read-only, bounded by its own constants.

   The replay figures are a **replay-only model**. They are not an upper bound on the incident's combined replay + binder + preflight work, and they say nothing about which limit ended the two first chunks. A prepare count must not be read as a request count (per-slot inserts share a batch), and the binder cost depends on the unbound cohort and the page size, not on replay. No bound on the incident's combined workload follows from these stand-in figures.

## Diagnostic (a): what a future failure will show

`discovery_workflow_step_failed` now carries `requests`, `d1Queries` (both `null` when any statement could not be instrumented, and the same at phase and operation level: a partial count never looks complete), the failing preflight operation `op` (`select`, `catalog`, `hydrate`) with its bounded input size `opSize`, per-phase `phaseUsage` and per-operation `opUsage` (`prepares`, `requests`, `batches`), and a diagnostic class for documented limit wording (`api_request_limit`, `bind_limit`, `sql_size_limit`, `result_size_limit`) without any error text. The diagnostic class is **logging only**: recovery eligibility still reads the unchanged recovery classification, and `tests/discovery-recovery-classification-parity.mjs` compares the verdict with a verbatim copy of the main@7504cc3 logic for raw and wrapped errors.

When the chunk dies and its checkpoint write fails too, `advanceDiscovery` logs the ORIGINAL error with an immutable snapshot of the meter taken at the original catch (before assessment, checkpoint and release), and `runWorkflowChunk` logs the checkpoint failure separately with the live meter, which includes the settlement work. `tests/discovery-metered-preflight-failure.mjs` drives that real double failure over the metered paged path (the whole-catalog statement fails after a replay that wrote slots, then the continuation write fails), and asserts nonzero invocation totals and exact phase and operation usage on the original line, a settlement line that is larger and carries no phase, an incomplete-count case (frozen statements make `requests` null at every level), and that no raw text or SQL reaches the log. `tests/discovery-workflow.mjs` covers frozen statements, a `bind` that returns the same object (instrumented once) and successful native batches. The catalog read is **unscoped** (every current admission row, one statement) and is reported with `opSize: null`; its row count is logged by the existing `discovery_catalog_read` line on success only.

## What is not established

- Which D1, Workflow or runtime limit ended the two first chunks, and which preflight operation was running.
- Whether replay or binder work before preflight contributed at all; the only evidence is ordering and the correlation above.
- The next failure with the new fields is the diagnostic that closes this. No fix, budget cap or recovery change is part of this change.
