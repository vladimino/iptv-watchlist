# AIR-835 (P14): deferred-start caller trace and registry-check status (5 December 2026)

**Captured:** 5 December 2026 (UTC), `main` `0bf18e9`. **Status: the registry slice is read (section 3a); the final disposition stays open until the remaining Tasks and external callers are accounted for (section 3b).** The code on this branch is the offline preparation of the "no user proven" branch (section 5). Nothing here changes a Task, a schedule or a historical R2 record.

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

## 3. Registry check

### 3a. Live registry read, 6 December 2026 (Europe/Madrid)

Read by the Coordinator through the Scheduled Tasks registry (read-only lookup and peek; no Task was run or changed), recorded in the [card comment](https://trello.com/c/1Dt3PUX9#comment-6b151ddb5cb3b206faf83630). 25 entries returned (cursor null, 13 paused, 93 completed in the counter), plus the legacy `:48` Task by its known ID: 26 saved definitions read in full, 0 enabled. SHA-256 per definition over the original saved prompt (no normalization), case-insensitive search over the whole prompt.

- `prediction_batch_key`, `invocationKey`: **0 matches** in all 26 definitions. No instruction to call `prediction_batch_start` with `deferred:true`.
- `deferred` appears only as `deferred_budget`, `deferredByRetry` and held or deferred-work reporting, not ADR 0193.
- The v2 `task00/15/30/45` (`manifestSize=7`) and the v3 Chat Tasks use `prediction_batch_start({trigger:"scheduled", manifestSize, taskId, answer:"envelope"})`, `start_pending` and `prediction_batch_manifest`: the ADR 0195 protocol. The older v2 `00/15/30/45` (`manifestSize=5`) are synchronous with a fixed `taskId`; `:48` is a synchronous start without `taskId` and is paused. All recurring Tasks are paused. 13 finished diagnostic definitions (variant A/B/C and AIR-588 experiments) also contain no key and no deferred call.

### 3b. What the read does not prove

- Lookup by ID of `IPTV Scheduled Task Drift` (`6ade65245de481919b816c5f5026c121`), the legacy hourly Task (`Automation_25293680bdb08191818ee2db30438f49`) and the retired EPG Task (`Automation_5d50308ce72c8191a50242fa604836b2`) returned not found or inaccessible in that context. That is not evidence of deletion or of being disabled.
- The returned set is an accessible slice: the completed counter exceeds the finished definitions received.
- Another MCP client (an ad hoc agent session or a script holding an Access token) is not proven absent. The 7-day Worker log window in section 2 is weak evidence only.

**Owner statement, 6 December 2026 (chat):** the Drift, legacy hourly and retired EPG Tasks are all disabled. This is the owner's word, not a registry readback; it removes them as live callers of a deferred start, and no external MCP client is known to the owner. The unreadable definitions are not re-read.

**Remaining (previously: still needed to close P14):** the remaining read-only registry export (Drift and any other IPTV or MCP definitions outside the accessible slice) and the owner's confirmation of any known external callers.

## 4. Disposition

ADR 0245 decision 10 branches on the registry result. The accessible slice shows no user, so this branch carries the **"no user proven" implementation as offline preparation**; it must not merge as the final disposition before section 3b is closed. If a user is found, the alternative is an idempotent D1 control row, dormant, with exact replay and fencing, and no automatic port.

## 5. What this branch changes (retire branch, offline)

- **Removed:** the MCP tool `prediction_batch_key`; the `deferred` argument of `prediction_batch_start` (tool schema and allowlist); the route arm, the receipt and readiness code (`deferredStart`, `startDecision`, `batchReceiptFor`, `startReceipt`, `startOutcomeAnswer`, `predictionStartPrepare`, `startReady`, `auxStartReadyWithManifest`); every read and write of `enrichment/batch-start/`; the key-derived run id and its readback arms; the lease `deferred` and `prep` fields and the short ready-lease TTL.
- **Typed refusal:** `deferred: true` over HTTP answers `400 deferred_start_retired` before any read or write.
- **Kept:** the ADR 0195 Task label start, `start_pending`, owned readback and `wrong_owner`; the ADR 0188 synchronous keyed start; ADR 0210 no-progress semantics; historical R2 receipts (never read or deleted).
- **Kept inert:** `runPredictionStartWorkflow` is a tombstone (no read, no write, no lease), and the `iptv-prediction-start` Workflow binding and class stay, because deleting a Cloudflare Workflow definition is a separate owner-gated operation.
- **Residual, not removed here:** the `prep` option of `leaseGuard` and `writeManifest` in `src/prediction-aux-d1.js` (unused by the runtime now), the Workflow binding, class and build export, and the text of ADR 0193 (unchanged, so no ADR merge gate is triggered; ADR 0245 already records the partial supersession).
- **Tests:** `tests/prediction-batch-start-deferred-retired.mjs` replaces the deferred-start test (typed refusal with no lease, run, record or instance; ADR 0195 start, repeat, readback and foreign-label refusal unchanged; inert tombstone). `prediction-aux-worker`, `prediction-aux-bench-lib`, `prediction-aux-budget`, `get-write-baseline`, `mcp` and `prediction-air-588-envelope` are updated to the labelled start. A mutation check ran the new test against the previous `src/enrichment.js` and `src/mcp.js`: it fails at the first assertion.
- **Not verified:** production behaviour. Everything above is offline.
