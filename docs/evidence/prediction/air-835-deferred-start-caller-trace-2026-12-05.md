# AIR-835 (P14): deferred-start caller trace and registry-check status (5 December 2026)

**Captured:** 5 December 2026 (UTC), `main` `0bf18e9`. **Status: INCOMPLETE. The live Scheduled Task registry could not be read, so no disposition branch of ADR 0245 decision 10 is selected and P14 is not Done.** Nothing here authorizes retiring the deferred start, deleting a receipt or changing a Task.

**Method.** Static code inspection at `main`, plus one read-only Worker log query (L0: `POST .../workers/observability/telemetry/query`, no write). No Task, flag, schedule, lease, model, TMDB or D1/R2 operation. Film ids and payloads were not read.

## 1. Source trace: every code path that can start or read a deferred run

| Surface | Location | Role |
| --- | --- | --- |
| MCP tool `prediction_batch_key` | `src/mcp.js:45`, handler `:217` | Issues `dk1.<32 hex>`; reads and writes nothing |
| MCP tool `prediction_batch_start` with `deferred:true` | `src/mcp.js:50`, validation `:351-354` | Only entry that creates a deferred attempt |
| MCP tool `prediction_batch_manifest` | `src/mcp.js:46` | Readback of the receipt outcome (`manifest_pending`, `start_refused`, `start_failed`) |
| Start route `deferred` arm | `src/enrichment.js:2917-2920`, `:3478` to `deferredStart` | Claim, marker and outcome under `enrichment/batch-start/` |
| `PredictionStartWorkflow` (`iptv-prediction-start`) | `wrangler.jsonc:60-62`, `src/enrichment.js:3438` | Instance is created only by `deferredStart` |

Findings:

- There is **no internal caller**: no cron hook, Workflow, script, `.github/workflows` job or Worker-side self-call issues `prediction_batch_key` or sends `deferred:true`. `grep` over `src`, `public`, `scripts` and `.github` finds the flag only in the start route, the MCP validation and the receipt builder.
- Every possible caller is therefore an **external MCP client**: a ChatGPT Scheduled Task, or an ad hoc owner or agent session. Code alone cannot show which exist.
- Repository prompts: only `scheduled-task-prompts/hourly-predictions-batch-v2-deferred-start-delta.md` and `...-task-id-delta.md` mention the key or deferred start. They are delta notes, not installed prompts. The accepted S7 prompts (`air-560-s7-taskid-*`) and the prepared AIR-588 candidates use the ADR 0195 `taskId` start, not the deferred one. Repository copies of prompts are not evidence of what is installed live.
- Tests covering the path: `tests/prediction-batch-start-deferred.mjs`, `tests/mcp.mjs`, and the P0 harness `tests/prediction-p0/harness.mjs`.

## 2. Worker log observation (7 days to 5 December 2026 UTC)

| Needle | Events |
| --- | --- |
| `prediction_start_prepared` | 0 |
| `deferredAccepted` | 0 |
| `prediction_batch_key` | 0 |
| `prediction_batch_start` (any start) | 8, between 28 Nov 23:49 and 30 Nov 03:52 UTC |

**Reading.** No deferred start is visible in the retained logs. The result is **weak**: ordinary starts also stop on 30 November, so the window mostly shows an idle producer, not the absence of a deferred caller. A Task that would use the deferred start is not excluded; it may simply not have run. Log retention (7 days) also says nothing about earlier use. Unknown is not absent.

## 3. Registry check: blocked

- The Worker cannot read the ChatGPT Scheduled Task registry ([scheduled-tasks contract](../../reference/scheduled-tasks.md), "The Worker cannot read the ChatGPT Scheduled Tasks registry").
- The session that produced this note has no ChatGPT Task registry access: no connector, no tool, no export. The Claude-side scheduled tasks of this session are a different registry and prove nothing about the ChatGPT Tasks.
- Documented readbacks (17 to 23 November 2026) are history. The current accepted configuration is the S7 `taskId` prompts, but the live prompts were not re-read.

**Read-only export needed from the owner or Controller** (one per Task, no edit, no run): for each of `IPTV Predictions v2 00/15/30/45`, the legacy `IPTV Predictions v2 48`, `IPTV Scheduled Task Drift` and any other Task that mentions IPTV or the MCP server: title, ID, enabled state, recurrence, and the **full saved prompt text or its SHA-256 plus a search result** for the strings `prediction_batch_key`, `deferred`, `invocationKey`, `batch_key`. Also confirm whether any other MCP client (another agent, a script holding an Access token) is known to call `prediction_batch_start`.

## 4. Disposition (not selected)

ADR 0245 decision 10 branches on the registry result. Both branches stay open:

- **No user proven:** retire the deferred-start runtime dependency (start arm, key tool, receipts runtime dependency, Workflow definition removal as a separate owner-gated operation) and keep the historical evidence and the ADR 0195 protocol.
- **User found:** idempotent D1 control row, dormant, exact replay and fencing, no automatic port; a separate migration or Task change becomes an owner-gated follow-up.

P11 stays blocked on P14 until one branch is proven.
