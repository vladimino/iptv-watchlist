# Predictions cutover closure (ADR 0245, P18 contract; executed by P11)

> **MCP runner tools removed (AIR-1235).** `prediction_batch_*`, `prediction_heartbeat` and `prediction_complete` are no longer MCP tools ([MCP](../reference/api/mcp.md#batch-runner-tools-removed-air-1235)). Where this page names one, it records the retired Task path; the Worker executor calls the matching `/api/enrichment/*` routes in-process. The procedure on this page can no longer be run through MCP.

> **Historical and non-executable (AIR-892). The cutover to `film_id` has happened and the closure operator, the parity tools and the shadow operator named here were removed. Do not run any command on this page.**

Executing any step is an L3 operation under the owner-approved P11 plan; this page authorizes none. The operator needs the relational schema, the writer integration, the enabled journal and the serving marker ([migration-control contract](../reference/data/prediction-migration-control-contract.md), [shadow backfill reference](../reference/data/prediction-shadow-backfill.md)); whether each is in place is read live, never taken from this page. The scan-based `catchUp` in [change capture](../reference/data/prediction-change-capture.md) is **historical only**.

## Before anything: read the present state live

Schema version, the domain, aux and recovery markers, the control row and the journal high-water come from an authorized live read (`readControl` is one read-only batch), never from this page.

## P8: journal consumption and parity

The operator protocol, the pinned snapshot token, the two separate owner envelopes (ENABLE L2, bounded shadow write L3) and the findings that must be closed before the L3 request are in the [shadow backfill reference](../reference/data/prediction-shadow-backfill.md). The dormant cycle that runs that protocol on injected handles (dry-run, guarded import, durable ack, bounded catch-up) is `src/prediction-shadow-operator.js` (removed, AIR-892), and the offline procedure is the [shadow operator runbook](prediction-shadow-operator.md). Neither authorizes a production step. The live preflight that runbook names is still required; an offline receipt is not a live binding. The dormant legacy-holder loader (gap G3, [AIR-923](https://trello.com/c/3zG448wh)) produces the P4 input and the `source` pin of the snapshot token from injected handles; running it against the real D1 and R2 is a production read that needs its own owner authorization in [AIR-926](https://trello.com/c/5osYjpA7), and its typed stops are **stop reasons, never retried automatically or waived**: `pin_moved` (the source or the identity mapping differs from the pin at the opening), `loader_coverage_unproven` (`source_moved`, `count_drift`, `mapping_moved`, `attribution_incomplete` or `closing_read_failed` at the closing; movement is covered only by the P18 journal replay of G4, never by the loader), `loader_incomplete`, `comparison_pin_mismatch` and `resolver_mismatch` (the comparison context or the resolution differs from the pinned one; start a new pass), `resource_limited` (`page_row_budget`, `page_sql_budget`, `film_budget:*`), `read_failed`. A holdpoint (`max_pages`, `pass_byte_budget`) resumes only from the checkpoint the pass returned (verified digest, pin and limits), never from a remembered cursor. The auxiliary batch stage is the P18 stage family and is not inventoried by the loader (G4/P11 own its drain and preserve coverage).

Loader stop reasons to treat as a restart of the offline pass (not a retry loop): `comparison_moved` (the compatibility pin moved), `mapping_moved`, `queue_moved`, `control_byte_budget` and `journal_evidence_unavailable`; a Film with `occurrence_not_executable:*` is evidence-only and is never compared or adopted.


1. After ENABLE record `activated_seq` and the baselines; `startPass` derives the pass identity from them.
2. Backfill the shadow rows and the ledger by `film.id`; run `boundedParityPage` for initial parity (separate, resumable).
3. (Carrier, AIR-924: the persistent acknowledgement row is the migration `migrations/0075_prediction_shadow_ack.sql` (carrier source `migrations/staged/prediction-shadow-ack.sql`), applied 14 Dec 2026 ([evidence](../evidence/d1-migration/air-924-0075-apply-2026-12-14.md)); the table is empty and the Controller's independent acceptance must precede any shadow write.) Consume the journal with `readJournalPage` (complete commit groups from a group boundary). P8 applies the page and durably persists `LedgerAck {passId, appliedSeq, lastCommitId}` with its ledger rows; only then `advance` with that acknowledgement. Verify coverage with `verifyCoverage`, keeping the module-stamped checkpoint. The persisted row also carries the applied generation of each stream; an invalid transition is refused by the module and by the carrier, a stored vector that is ahead of the live counters or does not match the named last commit stops the pass (`applied_vector_invalid`), and a vector that differs from the closing counters is never certified (`applied_vector_mismatch`). Recovery is forward reconciliation only, owner-approved; there is no production repair operation here. These passes are informational while the old authority is open.

## P11 closure operator (AIR-891): what can run and what cannot

`scripts/prediction-cutover-production.mjs` (removed, AIR-892) runs the closure and the flip: preflight, acknowledging empty commits, fence, readback, reopen, flip, unflip. The default invocation is inert; `--status` and `--verify` are SELECT only; every write mode needs its `--confirm` and an owner L3 GO. **This page and the script authorize no production operation.** Credentials: `D1_BACKFILL_ACCOUNT_ID`, `D1_BACKFILL_API_TOKEN`, `D1_BACKFILL_DATABASE_ID`.

**The serving marker** is the one row of migration [0109](../../migrations/0109_prediction_serving_marker.sql) (`prediction_serving`): `key_scheme`, `generation`, `new_commits`. Applying 0109 is its own owner GO; without the table the legacy authority serves. While it says `film_id`, the database refuses every write of the legacy queue document, pointers, lineage and fingerprints.

**The runtime is assembled behind the marker.** The bundle names the marker seam completed with the providers of [`src/film-prediction-runtime.js`](../../src/film-prediction-runtime.js), so the script no longer adds `runtime_not_assembled`. While the marker is absent or `legacy` the Worker answers as before, with one indexed marker read more. See [film.id runtime at the `film_id` route](../reference/data/film-prediction-runner.md#filmid-runtime-at-the-film_id-route) for what is not adapted.

`--flip --confirm flip --epoch E [--stage-rows N] [--unbased-owners U]` (E is the epoch the fence produced) runs the final parity and `completion()` itself, then sends one batch: the completion token re-proved fact by fact, no live lease, the reviewed stage count, the reviewed count of owners without a baseline, the marker to `film_id`, and the reopen of the writers. Any moved fact rolls all of it back. The batch is measured against the D1 bounds first (`batch_exceeds_limits`).

`--unflip --confirm unflip --generation G [--stage-rows N]` returns to the legacy scheme in one batch, only while `new_commits` is 0. The first relational prediction write under `film_id` sets it, and from then there is no way back through this script.

**Unproven historical versions.** ADR 0245 decision 9 accounts every legacy version as current, lineage or `unproven`. The final parity (also the one `--flip` runs) therefore does not report `missing_version` for a version that is absent from the relational store when every legacy row holding it has its own `unproven` reconciliation row for that key and content hash, and no row claims it as `chosen_current` or `lineage`. Any other absent version still blocks. "Unproven" means the effective classification: the latest appended `film_prediction_reconciliation_decision` of the source, else its first observation; a first observation that claimed the version stays a claim. `accounting.unprovenVersions` counts the excused and other unproven rows. The interim P9 comparator keeps reporting them as `missing_version`. Such a version is usually a history version whose fingerprint occurrence could not be proven (for example `occurrence_unproven:no_record`: its fingerprint differs from the current row of the key and no journal evidence or retained generation record exists).

**What the flip hides.** Unproven versions are not imported. After the flip Film history reads the relational lineage only, so they no longer appear there. Nothing is deleted: the frozen `prediction_pointer` / `prediction_lineage` rows, the R2 objects and the reconciliation rows (object key and content hash) remain. Retiring any of them needs its own authorization. The GO for step 8 names the `accounting.unprovenVersions` count.

**Not judged by the final parity, and who owns it.** An empty `prediction_batch_stage`: the drain before the fence (steps 3 and 5; rows left are reviewed with `--stage-rows`, and `completion()` binds them, it does not require none). Baseline coverage is judged by the flip itself, not by the parity: P10 (step 2), its dry run under the fence (step 7) and `--unbased-owners`. Profile records: the first `prediction_batch_start` at `film_id` saves the record of the active profile (idempotent), so no operator step is needed before the fence.

While fenced, every legacy prediction read and write is refused: predictions disappear from the pages, and the queue refresh of an EPG publication fails (the publication records `enrichmentQueueError` and completes). A fence ends with `--flip` or `--reopen`. Do not run it without a GO that names that effect.

**After the flip** the legacy queue document stays behind, frozen. No writer rebuilds it: the EPG publication, the other former callers, the hourly ordering writer and the policy exclusion no longer write it (ADR 0245 P12), and `POST /api/enrichment/queue/reconcile` answers `409 prediction_queue_retired`. Queue counts (`GET /api/enrichment/queue/status`, status, footer, monitor, Admin) are computed from the database; a count that cannot be proven is `null`.

### Legacy run left open

The film.id runner refuses every start with `predecessor_foreign` while the `latest` run is a legacy run that is not `complete`, `partial` or `stopped` and was not recovered (`running` or `interrupted`, also with an expired lease). After the flip nothing can settle it, so `--fence` and `--flip` refuse it (`legacy_run_open`) and `--status` shows it as `openLegacyRun`.

Settle it while the legacy runner still serves, before step 1: with an owner GO, one legacy `prediction_batch_start` started by hand with `trigger: "scheduled"`, `taskId: "task00"` and `manifestSize` 1, then `prediction_complete` with the same `taskId` and a stop reason (over MCP `prediction_complete` requires `taskId`, which only a `scheduled` start may carry), then `--status` again. A background pause of `predictions` refuses the start with `409 background_paused`: release the pause for this step only. A started run replaces the open one as `latest`, and its writes are journal events, which is why this precedes the catch-up. If the start answers `idle` or refuses, no run was created and the blocker stays: stop P11, there is no operator command for it. Under a fence, reopen first.

### Order of the final catch-up and the fence

The absorbing supplement (`--commit --supplement --absorb-journal`, [shadow operator runbook](prediction-shadow-operator.md)) reads the live legacy source and writes under `state='open'`, so it runs **before** the fence, with the legacy writers quiescent. This is the order of ADR 0245 Amendment 3: the fence batch proves that nothing was committed after the acknowledged position and otherwise rolls back.

| # | Step | Command (all with `--target iptv`) | Expected duration | Holdpoint |
| --- | --- | --- | --- | --- |
| 0 | Prediction Tasks stay paused; no Taste Profile publication (MCP included), no recovery confirm, no queue reconcile | none | whole window | owner |
| 0a | No legacy run left open | `--status` | seconds | `openLegacyRun` is `null`; otherwise [settle it](#legacy-run-left-open) before step 1 |
| 1 | Final catch-up: `--review`, GO, `--commit --supplement --absorb-journal` | shadow operator | hours (the supplement of 24 December 2026 was estimated at 3.5 h; run it detached) | result `supplemented`; any refusal stops P11 |
| 2 | P10 baseline for what moved | [baseline runbook](prediction-baseline.md) | minutes for a coverage re-run over a baselined corpus (one unsliced run); a first whole-corpus run takes hours | plan digest reviewed, GO |
| 3 | Preflight | `--status` (add `--stage-rows N` after reviewing the listed rows) | seconds | `fenceBlockers` empty; note `journalHead`, `control.fenceEpoch`, the stage rows and `unbasedOwners` |
| 4 | Only if the blocker is `unacknowledged_commit_markers` | `--advance-markers --confirm ack-advance` | seconds | repeat step 3 |
| 5 | Fence | `--fence --confirm fence --epoch E --journal-head S [--stage-rows N]` | seconds | owner GO naming E, S and N; a moved head or stream counter, a live lease or another stage count rolls the batch back |
| 6 | Readback | `--verify --epoch E+1` | seconds | `problems` empty |
| 7 | Final parity and baseline coverage under the fence | `node scripts/prediction-shadow-final-parity.mjs --verify <result.json>`, baseline `--dry-run` | parity about 1 minute; the baseline dry run over a baselined corpus takes minutes, unsliced | `done: false`, any blocker or any unexplained difference: reopen. `counts.planned` above 0: [apply under the fence](#baseline-dry-run-under-the-fence-shows-planned-above-0). Note `counts.unproven` as U |
| 8 | Flip | `--flip --confirm flip --epoch E+1 [--stage-rows N] [--unbased-owners U]` (runs the final parity and `completion()` again, and reopens the writers in the same batch) | minutes (two or more passes over the whole corpus), hard [600 s limit](#wall-clock-limit-of-the-operator) | owner GO; any blocker or refusal leaves the fence in place: fix and repeat, or reopen |
| 9 | Instead of 8, when the flip does not happen: reopen | `--reopen --confirm reopen --epoch E+1` | seconds | `state` open, modes `d1` |

**Coverage checkpoint.** `--advance-markers` moves the acknowledged position and the applied vector but carries the stored coverage checkpoint (`coverage_json`) forward unchanged; it walks no coverage and certifies none. The checkpoint therefore lags the position until the next journal consumption walks it from where it stood. Each walk step covers one page (at most 500 commits), so after a tail longer than that the next consumption can stop with `generation_not_verified` or `coverage_incomplete` and must be run again. A final parity or completion step must read fresh coverage, never the stored checkpoint.

Held stage rows are not touched by the fence or the reopen: they are preserved as evidence and listed by `--status`; `--stage-rows N` is the statement that they were reviewed.

**Rollback boundary.** Steps 1 to 4 write shadow rows and the acknowledgement only; the legacy authority is unchanged. Steps 5 to 7 are reversible by step 9 while `new_commits=0`, and step 8 by `--unflip` under the same condition. No command here reverts data. After a reopen the fence epoch has moved, so an earlier reviewed operation is stale: another supplement needs a new `--review`; `--advance-markers` reads the live epoch and still works. `--reopen` sends its guarded statements before any read. `write_may_have_landed` means a batch was accepted and only its readback failed. A write of unknown outcome is read back with `--status` before anything is repeated.

## Baseline dry run under the fence shows `planned` above 0

`planned` counts present current owners with no basis row, for example a pointer that a supplement wrote after the last baseline. ADR 0245 decision 16 requires the coverage before the writers reopen, and the flip checks it: it counts the current versions and fingerprint generations of present pointers that have no basis row (`unbasedOwners` in `--status`) and refuses (`unbased_owner_count_differs`) unless that number equals `--unbased-owners` (default 0). The same count is re-proved inside the flip batch. Neither the final parity nor `completion()` reads basis rows.

The [baseline apply](prediction-baseline.md) **works under the fence**. Its insert is guarded only by the pointer, the absence of a basis for that owner, the Film revision and the Person authority ([`baselineInsertStatement`](../../src/film-prediction-baseline.js)); no statement or trigger on `film_prediction_basis` reads the migration control row or the domain modes. It does not set `serving.new_commits` and is not part of the completion token.

1. Keep the fence. Review the dry run (`counts`, `provenStaleByField`, the digest). Basis rows cannot be changed or deleted, also after a reopen.
2. With an owner GO naming the digest, run `--apply`. Expect `written` = planned and `notWritten` 0.
3. Take a new dry run. `planned` must be 0 before the flip. `unproven` owners are not planned: they stay `basis_unknown`. Pass their number, `counts.unproven`, as `--unbased-owners`; the GO for step 8 names it. It must equal `unbasedOwners` of `--status`; a difference means an owner that was neither baselined nor reviewed. The script compares counts only, it does not judge why an owner has no row.
4. `film_revision_moved` or `person_authority_moved` (metadata writers are not fenced): dry run again and apply the new digest. `pointer_moved` or `unexplained` under a fence: stop and reopen.

Predictions stay hidden while the fence holds. If the owner does not give the GO now, reopen.

## Wall-clock limit of the operator

`prediction-cutover-production.mjs` talks to D1 through [`createHttpD1Env`](../../scripts/events-d1-http-env.mjs) and overrides only the request (2,000) and statement (20,000) budgets, so the default **600 seconds** of wall time applies to each invocation, from the start of the process. No flag changes it. The client also has no retry and no rate-limit wait here.

A flip reads the whole corpus in that window. What a stop means:

| What happened | stderr | State | Next |
| --- | --- | --- | --- |
| Limit reached before the flip batch was sent (`budget_exceeded`), or a read failed | `budget_exceeded …` or the read error | nothing written, still fenced | do not repeat blindly: a slow pass will be slow again. Reopen, or raise the limit by a reviewed code change |
| The batch was in flight when the remaining time ran out (the request timeout is cut to it) | `write_uncertain …` | unknown | `--status`: `serving.keyScheme` `film_id` means the flip landed; `legacy` and `control.state` `fenced` means it did not |
| The batch was accepted and the readback failed | `write_may_have_landed …` | flipped | `--status` |

The duration of a production flip has not been measured. Time the final parity of step 7: the flip runs it again, then walks coverage and `completion()`.

## Resuming prediction Tasks at `film_id` (acceptance)

Runs after the flip, by the owner or under the owner's GO. It authorizes no Task change. Behaviour of the route: [runner reference](../reference/data/film-prediction-runner.md#filmid-runtime-at-the-film_id-route).

### What differs for a Task

- A background pause of `predictions` or of everything ([ADR 0303](../adr/0303-owner-pause-of-background-work.md)), or an unreadable pause, refuses a real `prediction_batch_start` with `409` `background_paused`, also a repeat of a live run's start. A dry run is allowed; a started run keeps heartbeat, hold, submit and complete.
- A start with `dryRun` returns film ids only. `pin` is refused (`pin_not_served`).
- Manifest `part=item` is refused (`item_not_served`), although the tool description still offers it; held items are committed with `useHeld`.
- `unknownEligibility` lists Films left out because eligibility cannot be decided. The batch can be shorter than asked, or `idle`.
- `manifestSize` defaults to 100.
- The film.id runner writes no per-step diagnostics. `recentRuns` of `GET /api/enrichment/status` lists its D1 run records ([row shape](../reference/api/run-diagnostics.md)); there is no `diagnostics` field.

### Before the fence

`--status` must show `openLegacyRun` `null` ([why](#legacy-run-left-open)); the fence and the flip refuse otherwise.

### Canary

No Task is enabled yet. One manual invocation, one Film, through `/mcp`. The MCP tools accept `taskId` only with `trigger:"scheduled"` and require it for manifest, submit, heartbeat and complete, so the canary uses `trigger:"scheduled"` with one fixed label, although it is started by hand. No code path treats one label differently; use `task00` and enable that Task first.

1. Run `--status`. Note `serving.generation` (for `--unflip`) and `serving.newCommits` = `false`/0.
2. Release the pause that covers `predictions` (this also allows any enabled Task to start: keep them disabled). If the pause is the one for everything, releasing it resumes the other background processes too.
3. `prediction_batch_start` with `trigger:"manual"`, `dryRun:true`, `manifestSize:1` and no `taskId`: expect `dry_run` with one film id.
4. `prediction_batch_start` with `trigger:"scheduled"`, `taskId:"task00"`, `manifestSize:1`: expect `running`, `filmsSelected` 1. This takes the lease and writes the manifest and the run; rollback is still possible.
5. Generate the item. Submit it with `dryRun:true` first: require `would_write` and `liveInput` `same`. A dry run writes nothing.
6. Submit for real. Do not use `hold`, and do not send a `failure` item or an item the dry run refused: a recorded validation failure writes a retry row, which **ends rollback** without producing a forecast.
7. `prediction_complete` with no `reason`. Expect `status` `complete` and `counts.created` + `counts.recalculated` = 1.

### Success

All of these, for the canary Film:

- the submit answer has `results[0].status` `created` with a `versionId` (`already_current` or a replay of an older version is not a new forecast);
- `film_prediction` and `film_history` (`/mcp/site`) show that forecast with its new generation time;
- `GET /api/enrichment/status` `lastRun` names the run with `added` or `updated` = 1;
- `--status` shows `serving.newCommits` = 1.

Then enable the one Task. Accept its first natural run by the same four facts over its `lastRun`, with `failed` explained; then enable the others.

### Stop rule

`serving.newCommits` decides. A trigger of migration 0109 sets it on the first insert or change of a relational version, fingerprint generation, pointer, lineage **or retry** row.

- **`newCommits` 0** (rollback open): on any unexpected answer, do not submit. `prediction_complete` the run so the lease is released and no film.id run stays `running` (or wait for the 12-minute lease to expire; then the run stays `running`), pause `predictions`, then with an owner GO `--unflip --confirm unflip --generation G [--stage-rows N]`. It refuses while a lease is live. The legacy runner starting after a completed or abandoned film.id canary run is tested offline (`tests/film-prediction-runtime-canary-lib.mjs`), not exercised in production: read `GET /api/enrichment/status` and take a legacy dry-run start before resuming anything.
- **`newCommits` 1** (no way back): `--unflip` is refused. Stop issuance by pausing `predictions` and keeping or disabling the Tasks (owner), let a live run finish or expire, and fix forward. `--fence` is refused at `film_id` (`serving_film_id`).
- **Lost or unclear submit answer:** send the same body again; do not generate anew. Then read `--status` before deciding which of the two cases applies.

## Relation to ADR 0245 decision 16

The operator table above is the procedure. It differs from the generic closure contract in these points:

- It does not take the runner lease or bump its epoch: the Tasks stay paused (step 0), and the fence, flip and unflip batches refuse a live lease. Held stage rows are preserved and named with `--stage-rows`.
- It does not drain the journal page by page: the supplement and `--advance-markers` move the acknowledgement, and `--flip` itself runs the final parity, coverage and `completion()`, with `completionFence(token)` at the front of its one batch, which also reopens the writers.
- Baseline coverage (P10) is not part of `completion()`; the flip checks it beside it, as the reviewed count of owners without a basis row.
- Nothing calls `newAuthorityCommitStatements`. The irreversibility point is `prediction_serving.new_commits`, set by the triggers above.

An unknown receipt does not prove no side effect: read the target before deciding on a retry.
