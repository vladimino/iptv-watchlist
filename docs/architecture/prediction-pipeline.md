# Prediction pipeline

The external ChatGPT caller performs model generation; the Worker manages the queue, profile and validation. Mutable prediction state is D1-authoritative after the schema v7 marker activation on 3 November 2026 ([ADR 0078](../adr/0078-d1-authoritative-prediction-domain.md)). The diagrams below reflect the [runner contract](../reference/api/prediction-runner.md), [Film lifecycle](../reference/domain/film-person.md) and [profile ADR](../adr/0013-versioned-taste-profile.md).

The active taste profile is read through one loader: the D1 record of [the profile store](../runbooks/taste-profile-store-switch.md) once switched (AIR-1192), else the legacy row and R2 body. The publication preview counts the affected, unaffected and unknown-feature predictions with the compatibility rule of selection.

Batch runner v2 is the only prediction protocol ([ADR 0167](../adr/0167-retire-prediction-runner-v5.md)); its flow is the [batch runner v2 diagram](#batch-runner-v2) below. The one-film v5 runner (`prediction_start`, `prediction_next`, `prediction_submit`, `prediction_validate`) is retired; its stored run records stay readable.

Migration `0007` is applied. On 30 November 2026 `prediction_domain_authority` read `d1` with writes `held` ([re-audit](../evidence/d1-migration/air-546-mutable-r2-reaudit-2026-11-30.md)). The batch runner commits only with the marker `d1` (`batch_runner_requires_d1` otherwise). With `PREDICTION_DB_REQUIRED=on`, marker `r2`, a missing binding, a missing schema or missing tables throw `prediction_domain_unavailable`. Queue, profile, fingerprint pointers, runs and leases are D1 (`PredictionD1` inside `saveJSON`). Immutable version bodies stay in R2. There is no production rollback of mutable prediction state onto R2 ([ADR 0078](../adr/0078-d1-authoritative-prediction-domain.md), [ADR 0162](../adr/0162-d1-only-authority-retire-rollback-toolchain.md)).

The fingerprint schema/hash tracks the film independently from a personal prediction, which also requires the current profile version/hash and prompt version. A profile change makes predictions stale without forcing a fingerprint regeneration; EPG showtimes do not invalidate either. An unfinished EPG seal does not decide whether a trusted film may be scored ([ADR 0154](../adr/0154-prediction-eligibility-independent-of-epg.md)): the stored queue stays runnable, and showtimes change only hot/cold order when they come from a completed programme snapshot (or from last-known completed priority no older than 36 hours). The batch submit writes the immutable content body and generation record first and then `fingerprint.json` as a pointer with provenance ([fingerprint compatibility](../reference/domain/fingerprint-compatibility.md#storage)); a declared fingerprint schema or prompt transition re-queues only the films it reaches, bounded within each batch, under the transition rule ([ADR-0035](../adr/0035-selective-fingerprint-transition-compatibility.md); no switch since [ADR 0047](../adr/0047-retire-fingerprint-compatibility-switch.md)), and a run ends when the Worker's versions change under it. No runner restores a fingerprint pointer to an earlier generation record after a schema or prompt rollback any more ([ADR 0167](../adr/0167-retire-prediction-runner-v5.md)); such a fingerprint is regenerated. One malformed film output is deferred with exponential backoff rather than discarding successes. After ten saved per-film retryable failures the identity stays in `retries` and leaves automatic selection ([ADR 0152](../adr/0152-prediction-retry-attempt-budget.md)); it is not marked predicted and is not a catalog exclusion. The batch runner v2 diagram is a conceptual view of the runner protocol, not an assertion that every branch occurs on each invocation.

The batch preflight and the per-film `validation_failure` of the batch submit share [one validation contract](../reference/api/enrichment.md#submit-validation-contract): the schema the client reads carries the exact rules the Worker validates with, and a rejected submit returns the violated field and code from that closed vocabulary alongside the per-film failure and `retryAt`. The Worker remains the only validator and the only writer; the client's preflight is a convenience that cannot admit a payload the Worker would reject.

**Run events.** A batch v2 run writes one terminal Event, parked as a durable record before the Events Log item ([ADR 0146](../adr/0146-batch-v2-single-terminal-prediction-event.md)); start and stop records of the retired v5 runner may still be pending. A delivery that failed or was interrupted is completed by the next authorized start, inside the writer lease, from the latest run's records and a small index of earlier failures; after eight failed attempts an entry is quarantined and shown in the status read. No read delivers an event ([events](../reference/domain/events.md#delivery-of-prediction-run-events), [AIR-416](https://trello.com/c/f7FX4Elk)). The delivery is part of the batch start.

## Batch runner v2

**Start cost at `film_id`.** The start reads and judges the selected Films together: independent read-only statements issued in the same turn travel as one D1 batch (`src/d1-read-coalescer.js`, one instance per request, writes untouched), so the number of D1 round trips does not grow with the number of Films. The statements, rules and manifest are unchanged; a failing batch is repeated per caller so each read keeps its own error.

[ADR 0122](../adr/0122-prediction-batch-runner-v2-dual-protocol.md) defines the batch protocol and [ADR 0167](../adr/0167-retire-prediction-runner-v5.md) makes it the only one. It uses the queue, the runner lease, the retry records and the D1/R2 persistence of the retired v5 runner. Contract: [batch runner v2](../reference/api/prediction-runner.md#batch-runner-v2).

```mermaid
sequenceDiagram
    actor Client as ChatGPT runner v2
    participant MCP as Worker MCP tools
    participant Queue as Prediction queue and lease
    participant Store as D1 pointers and R2 bodies
    Client->>MCP: prediction_batch_start with taskId (a standing Task, while a manual or diagnostic start sends none) and optional manifestSize (1..100, default 100)
    opt Task start (taskId present, ADR 0195): early claim before any preflight
        MCP->>Queue: Claim the runner lease first (short claim, same ownership epoch, taskId stored on the lease)
        alt A live lease of the SAME taskId, same arguments, same epoch
            MCP-->>Client: The same stored manifest, or start_pending (runId, epoch, retryAfterMs) while the first start still prepares it, no new run and no write
        else A live lease of another taskId, or of a run without one
            MCP-->>Client: already_running, names the holder, nothing assigned, no manifest
        else Same taskId, other start arguments
            MCP-->>Client: task_args_mismatch, no write
        end
    end
    MCP->>Queue: Read-only preflight: stored queue and its generation, recovery slots first then hot first, up to manifestSize films, measure the whole answer
    alt A live runner lease exists and this start holds no claim (an unlabelled start: another v2 run or a stored legacy v5 run)
        MCP-->>Client: already_running, names the holder, no manifest, no queue write
    else No live lease, or this start holds its own claim
        alt Nothing eligible or capacity 0 on a current queue
            MCP-->>Client: noop or blocked quota, no lease, no run, no stop Event
        else Queue current and the answer is over the byte limit
            MCP-->>Client: manifest_too_large, zero writes, nothing shortened
        else Fits, or the queue needs a refresh
            opt Stale queue, or films already current or without admission (ordering drift of the same generation waits for the hourly writer, ADR 0204)
                MCP->>Queue: Refresh and settle, the named effects of batch_start
                MCP->>Queue: Second read-only preflight, the new baseline
                alt Still over the byte limit
                    MCP-->>Client: manifest_too_large, queue refresh is the only effect
                end
            end
            MCP->>Queue: Acquire the one runner lease (a Task start already holds it from its early claim and converts it, same epoch)
            MCP->>Queue: Revalidate queue generation, select ready films with staged ids excluded from the hot/cold lane, exact answer
            alt Changed, or over the limit with real values
                MCP->>Queue: Release the lease (or the claim of a Task start)
                MCP-->>Client: queue_changed or manifest_too_large, acquire and release only
            else Unchanged
                MCP->>Store: Drain transferable stage onto this run (commit fresh, drop stale)
                MCP-->>Client: Manifest of new films, drained counts, profile, contract, epoch, or with answer envelope its compact ready envelope (ADR 0205)
                opt The start was called with answer envelope (ADR 0205)
                    Client->>MCP: prediction_batch_manifest for the profile, the contract and every film part
                    MCP-->>Client: The stored parts, each with the same runId and manifestHash
                    Note over Client: Check every part against the envelope and assemble the whole manifest before any research or submit
                end
                loop Until every selected manifest film is settled
                    opt Model call may be long
                        Client->>MCP: prediction_heartbeat, before the call and at least every 5 minutes
                        MCP->>Queue: Renew lease, same ownership epoch
                        MCP-->>Client: expiresAt and epoch
                    end
                    Client->>Client: Generate up to generationSize films (template 1) into a submit buffer
                    opt Buffer reaches submitBatchSize (template 5) or 56 KiB, or end of manifest
                        Client->>MCP: prediction_batch_validate, buffer candidates with assessment, read-only preflight
                        MCP-->>Client: Per-film issues, no storage read or write, no run or lease
                        opt A candidate has issues
                            Client->>Client: Correct only what real knowledge supports, at most one re-preflight, otherwise a failure item
                        end
                        Client->>MCP: prediction_batch_hold, same valid items, runId and epoch (write auth only)
                        MCP->>Store: CAS-merge transferable stage by item digest (origin runId is provenance)
                        alt This run still owns the lease
                            Client->>MCP: prediction_batch_submit with useHeld true, or buffer items
                        else This Task terminated
                            Note over Client,Store: Stage outlives the run, the next batch_start drains it
                        end
                        MCP->>Queue: Set the submit gate, an overlapping call gets submit_in_flight
                        MCP->>MCP: Validate each film, compare profile impact
                        loop Each valid film in order
                            MCP->>Store: Immutable body, then the create-only assessment object when one was sent, then one D1 batch guarded by lease epoch and gate
                            MCP->>MCP: Save the film result in the run record
                        end
                        MCP->>Queue: One queue settlement for the call, clear the gate, renew lease
                        MCP-->>Client: Per-film results, partial success, a replay of the same body recovers a crash
                        Client->>Client: Clear the submit buffer and continue
                    end
                end
                alt Profile or contract drift after the last submit
                    Client->>MCP: prediction_complete with reason manifest_spent
                    MCP-->>Client: 409 Profile or Contract changed — fenced, not a false normal complete
                    Client->>MCP: prediction_complete with systemic reason profile_changed or runner_aborted
                    MCP->>Queue: One terminal Event (presentation batch_v2_terminal), release lease
                else Manifest spent with matching profile and contract
                    Client->>MCP: prediction_complete with reason manifest_spent
                    MCP->>Queue: One terminal Event (no start or progress Event), release lease — global queue may still have ready films
                    MCP->>Store: Settle at most 10 expired diagnostic rows, resume cursor, do not fail the complete
                end
            end
        end
    end
    Note over Client,Store: A dry run with dryRun true ignores the lease, reads and validates the same way and writes nothing: no lease, run, queue or storage write
```

The accepted `prediction_batch_validate` preflight ([ADR 0131 (Accepted)](../adr/0131-batch-candidate-preflight-tool.md)) is a pure read of the contract validators: it touches no storage, run, lease, queue or profile and does not replace the validation of `batch_submit`, which stays authoritative and also checks the manifest, `inputHash` and live profile. [ADR 0157](../adr/0157-batch-candidate-hold-and-honest-complete.md) stores submit-ready items in a **transferable** stage (`enrichment/batch-stage.json`). The generating run's lease authorizes the write; the next `prediction_batch_start` drains fresh items onto the new run and drops stale ones. `external_termination` still releases the lease. `useHeld` remains for same-run recovery. The v5 `next` and `submit` refuse a v2 run, and `batch_submit` refuses a v5 run, so one run belongs to one protocol. A `batch_submit` is a sequence of per-film commits and one queue settlement, not an atomic unit; replaying the same body recovers a crash. A v2 run that ends with `manifest_spent` ([ADR 0136](../adr/0136-prediction-batch-manifest-size-and-spent-complete.md)) releases the lease as a normal complete while unsubmitted films of a failed short run stay in the queue for the next `batch_start`. The Events Log receives one terminal `enrichment-<runId>` with `presentation: batch_v2_terminal` and no start or progress item ([ADR 0146](../adr/0146-batch-v2-single-terminal-prediction-event.md)). A hot film that arrives mid-run waits for that start. Rollback is to disable the v2 Task and re-enable the v5 Task; no data moves.

The optional per-film assessment ([ADR 0132](../adr/0132-prediction-assessment-artifact.md), [contract](../reference/api/prediction-assessment.md)) travels only on the batch runner v2 items. Its own immutable R2 object `enrichment/films/<filmId>/predictions/assessments/<predictionSha256>.json` is written after the version object and before the guarded D1 commit, so a committed prediction has its assessment when one was sent and a failure before the commit leaves only unreferenced objects. It is a diagnostic: no rule, queue, freshness verdict, D1 row, bundle, view index entry, Event or public response reads or carries it.

### Multi-Task use of batch v2

**Keyed start and early claim (ADR 0188, additive, not drawn above).** A `prediction_batch_start` that carries an `invocationKey` takes the runner lease as a short `claim` (180 s, checked at each stage boundary: by a lease read while its last write is younger than 30 s, renewed otherwise, AIR-588) right after the cheap guards, converts it to the run's lease under the same epoch immediately before the first persist side effect, and releases it on every exit that creates no run. A repeat of the same invocation (same key hash and argument hash, live holder, no client `batch_submit` yet) joins: it returns the stored manifest, or `start_pending` within 10 s, and never writes. The persist of a claimed start holds one internal gate token: every D1-routed authoritative write (previous-run recovery, run record, `latest-run`, queue and progress, staged drain) carries the commit guard, so a handler that lost the lease commits nothing and answers `start_claim_lost` without a stop Event or step; the R2 objects keyed by its runId (diagnostics row, sources, manifest) are written only after a held-gate check and are inert if the lease changes in the unavoidable window after that check. The frozen answer carries the converted runner lease expiry (12 minutes since AIR-588). Everything else, and every start without a key, behaves as drawn. The behaviour is dormant until the Task prompts send a deterministic key.

**Start latency (AIR-588, [ADR 0204](../adr/0204-prediction-ordering-drift-leaves-the-start.md) and [ADR 0205](../adr/0205-batch-start-compact-ready-envelope.md), both Accepted).** Three measures shorten and lighten the synchronous start without changing its fences. A1: inside one request scope the schema-shape probes (`sqlite_master`, `schema_contract`) are read once per fenced stage, and a young claim or persist gate is checked by a lease read instead of a lease write (and its R2 mirror). A2: ordering drift of the same completed generation (a changed assigned-shows signature or a reached window edge) is no longer rebuilt inside the start while the stored queue has work and is younger than 90 minutes; the start itself rebuilds a queue past the bound (the hourly ordering writer that used to rebuild it earlier is retired, ADR 0245 P12). A2 does not cover a stale queue, an unreadable or missing signature, a new or carried generation or an idle queue. C: a start that sends `answer: envelope` gets the compact ready envelope of its stored manifest (run id, epoch, hash, limits, part list) and reads profile, contract and film parts with `prediction_batch_manifest`; the run and its manifest are unchanged, and without `answer` the whole manifest is answered as before. No installed Task prompt uses C until a separate owner-approved prompt change.

**Runner lease TTL (AIR-588 containment, 24 Nov 2026).** The runner lease lives 12 minutes (`RUNNER_LEASE_TTL`, published as `leaseTtlMs` 720000), the value AIR-544 used before its rollback to 15. Every start, heartbeat, hold, submit and checkpoint of the owner restores a full 12 minutes under the same epoch; the prompts' 5-minute heartbeat is unchanged. A run that stops renewing shortly after its start therefore frees the runner before the next quarter-hour Task, which takes it over with epoch + 1, while the old owner's late writes stay fenced. A live lease is never re-dated: every expiry decision reads its stored `expiresAt`, so a lease written by the 15-minute Worker keeps that expiry until its next write. The start claim (180 s), the ready lease (180 s), the commit gate, ownership, epochs, retries and the ordering clocks are unchanged.

The diagram above is one invocation. Four independent hourly Tasks run it (`:00`, `:15`, `:30`, `:45` Europe/Madrid) with `manifestSize=5`, `generationSize=1`, `submitBatchSize=5`; the flow, overlap and `already_running` handling are in [scheduling and orchestration](scheduling-and-orchestration.md#four-independent-hourly-predictions-v2-tasks). The live Task registry, not this page, is the authority for which Tasks are enabled; the per-film research, `assessment` and validation rules are the same in every Task. Selection stays queue-ordered: each short run takes the next five eligible films, and films left unsubmitted stay queued for a later start.


### Task label for the standing Tasks ([ADR 0195](../adr/0195-scheduled-task-id-as-run-owner-label.md), Accepted 22 Nov 2026)

The four hourly Tasks carry a fixed label (`task00`, `task15`, `task30`, `task45`) that the Worker stores on the runner lease and the run next to `runId` and `epoch`. A start by a Task claims the lease before the heavy work (the early claim of ADR 0188). A repeat of the **same** label within its live lease and with the same arguments returns the same stored manifest (or `start_pending` while the first start prepares it) and creates no run; another label is `already_running`; a labelled run is operated, read back and completed only by its own label (`wrong_owner` otherwise, before any write). `runId`, the epoch and the compare-and-swap still fence every write; an expired or released lease starts a new run, never the old one. The start sequence above shows the early claim and the three Task outcomes; the Mermaid rendering of this page is checked on GitHub itself (see the PR). The deferred start below and ADR 0188's per-invocation key remain in code but are no longer the target of the Tasks.

### Deferred start (ADR 0193): retired

Removed in runtime by AIR-835 (P14, [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 10) after the live Scheduled Task registry read of 6 December 2026 found no user ([evidence](../evidence/prediction/air-835-deferred-start-caller-trace-2026-12-05.md)). The issued key, the receipt, the Workflow preparation and the `enrichment/batch-start/` records are gone from the ordinary runtime; the standing protocol is the Task label start above. The earlier sequence diagram of this path is deleted with it.

### Auxiliary state: stage, sources, manifest and outbox ([ADR 0194](../adr/0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md), Accepted; D1 is the only authority and the legacy R2 code is retired)

The held stage, the run sources, the persisted manifest and the event outbox live only in D1, behind their own marker `prediction_aux_authority` ([AIR-553](https://trello.com/c/ouMIBO00)). The Worker has **no R2 arm** for these four families: retiring the legacy serving, writing and fallback code was already prescribed by [ADR 0194](../adr/0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md) and by the single-authority and retire-the-rollback-toolchain principle of [ADR 0162](../adr/0162-d1-only-authority-retire-rollback-toolchain.md) and was delivered by [AIR-591](https://trello.com/c/4QzVYakE) under the [owner decision](https://trello.com/c/4QzVYakE#comment-6b0bf59a47c94de5fd9ef927). The earlier cutover (marker `d1` at generation 2 since 24 Nov 2026; [cutover evidence](../evidence/prediction/air-554-cutover-2026-11-24.md)) is history; the [retirement evidence](../evidence/prediction/air-591-legacy-aux-r2-retirement-2026-11-29.md) lists what was removed and what stays. The stage table may still hold rows the legacy runner held before the `film_id` cutover (keyed by a stored id). The `film_id` runner keeps them unchanged as evidence and never reads, transfers, commits or drops them; they still occupy their share of the stage caps (10 rows, 56 KiB), so a `film_id` hold has only the remainder and answers `stage_full` beyond it.

```mermaid
flowchart LR
  req["Runner request or Workflow preparation"] --> marker{"Domain marker d1 and aux marker, read once per request"}
  marker -->|"d1"| rows["D1 rows: stage and head, source revisions, manifest and pieces, event outbox"]
  marker -->|"closed"| shut["Typed refusal prediction_aux_closed. No access to the retired R2 families"]
  marker -->|"r2, missing or invalid marker, schema or table error, binding error"| unavail["Typed refusal prediction_aux_unavailable: fail closed. No access to the retired R2 families"]
  marker -->|"write generation moved during the request"| cas["Guarded batch refused: prediction_aux_cas, nothing committed"]
  marker -->|"domain marker not d1"| dom["Ordinary domain refusal prediction_domain_unavailable"]
  rows --> journal[("Events journal in R2: events/items")]
  rows -. "same D1 batch" .-> lease["Runner lease guard and prediction marker"]
  rows -. "stay in R2" .-> receipts[("Deferred-start receipts and run diagnostics in R2")]
```

The marker modes `r2`, `closed` and `d1` and the chain between them ([ADR 0196](../adr/0196-prediction-aux-admission-closed-state.md)) are unchanged in the schema: the Worker serves only `d1`. A request in any other state is refused before it starts (`prediction_aux_closed` for `closed`, `prediction_aux_unavailable` otherwise) or throws the same typed error inside a step; it never reads or writes the legacy R2 objects, and the frozen pre-cutover R2 image is not a fallback. Backup recovery is only an owner-approved roll-forward or D1 recovery.

With the marker at `d1`: every auxiliary write is one D1 batch that asserts the marker generation (and, for run-owned writes, the runner lease with its gate token where one exists); the readiness edit of a deferred run and its manifest rows are one batch; a drain settles a staged row in the same batch as the film's prediction; a part of the manifest is read from the pieces that cover it and verified against per-piece digests; a skipped request without the lease is admitted by one insert on its identity, capped at 256 active pending records. The Events journal and the deferred-start receipts stay R2 objects.

## Worker executor (ADR 0318, disabled)

**Target rating kept out.** Besides the anchor films and rating examples, the profile body (including the owner's instruction) loses every entry about the target and every sentence that names it, by its own and the TMDB titles, ignoring case, punctuation, ё and Russian endings; a sentence goes whole unless it is a clean list where every part ends in its rating, so another Film's note can go with it. Limits: a one-word title must be capitalised; spellings that are none of these titles (other alternative titles, or the TMDB ones when that read fails) are not matched.

**Named Films in shadow.** A manual `shadow` instance may carry `filmIds` (1–20 canonical ids, `film:<n>` or `film--<n>`): exactly those Films are computed, also when they already have a prediction, and no prediction, run or research row is written (the spend is recorded). Each result carries the Film id, title, rating, `p4`, rating basis, `webChars` and colour; stored research is used only while its input digest matches, and a Film without a readable input is reported as `input_unavailable`. `on` never reads `filmIds`. Such a run may also carry `compareModels` (from the fixed list `COMPARE_MODELS`): each named model gets the same prediction prompt and facts as the executor model, and each result lists its rating and `p4` under `compared`; nothing from them is stored beyond the spend. With `draftProfile` (a profile body) every model of the run is also asked with that draft on the same facts, reported as `<model>#draft`; nothing is published or stored.

**Groups of three.** A portion is computed three Films at a time (`CONCURRENCY`). Each Film's search and model calls are one Workflow step whose stored result is the submit item; heartbeats and the executor's own D1 writes go one at a time. When the group is finished, its items go to `batch_submit` as one request (split only to stay under the body limit). The submit still commits Film by Film, each in its own guarded batch; what the group shares is the lease gate and the run record writes. The submit is a separate step, so repeating it pays for nothing again and a replay answers `already_current`. When one Film stops the portion, the items already paid for in its group are still submitted (also when another Film step itself failed), except after a lost lease. Statuses are matched by Film id.

`PredictionExecutorWorkflow` (binding `PREDICTION_EXECUTOR_WORKFLOW`, [`src/prediction-executor.js`](../../src/prediction-executor.js)) computes predictions on Workers AI ([ADR 0318](../adr/0318-the-worker-computes-predictions-on-workers-ai.md)). It is delivered disabled: the variable `PREDICTION_EXECUTOR` is absent, and only `on` lets the two-minute recovery tick create an instance ([continuous work](scheduling-and-orchestration.md#worker-prediction-executor-continuous-work-adr-0318-disabled)). No route creates one. It is a client of the batch contract above and adds no write path or queue.

A submit refused with `profile_changed` (the Taste Profile was published during the portion) ends the portion with that reason; the next tick starts a portion under the new profile ([ADR 0325](../adr/0325-the-film-id-runner-keeps-only-the-profile-fence.md)).

```mermaid
flowchart LR
  I[Workflow instance] --> G{PREDICTION_EXECUTOR, pause, spend limit}
  G -->|closed| X[nothing]
  G -->|open| S[batch start, or dry-run selection in shadow]
  S --> F[per Film: TMDB, Wikipedia, Web Search]
  F --> M1[model call 1: facts]
  M1 --> M2[model call 2: prediction from facts, profile, ratings of the series and similar Films]
  M2 -->|on| C[batch submit and complete]
  M2 -->|shadow| R[result in the Workflow output]
```

**Calibration of the rating call.** The published Taste Profile's `ratingScale` and `calibration` are the only scale. The prompt says how to apply them: no 4.0 by default; 4.0 does not require anything exceptional: solid, logical execution is enough, but it has to show in concrete facts about decisions, consequences and ending, not in the premise; a close analogy is named when there is one, and its absence or an unknown fact does not lower the rating by itself; actors, director, franchise, profession, genre and premise do not raise a rating. These are instructions to the model, not caps in code. The examples are the ratings of other parts of the series and, as weak context, of Films sharing genres taken from the high, middle and low ratings. The facts carry no critic verdicts (ADR 0318 decision 3), so execution is judged from events, decisions and ending only.

- A stored fingerprint is reused for a new prediction only while it is compatible and not thin (AIR-1233). It is thin when its declared confidence is `low` or the derived confidence is `low`, which includes a legacy record without evidence; a thin one is generated anew, and a held result that reused it is dropped. This is the compatibility verdict of the `film_id` runner, so it applies to every producer of that route.
- `shadow` writes no prediction, run, research or series; the calls it pays for are still recorded in `prediction_spend`.
- Sources: the Wikipedia article (English, Russian or original language, found by TMDB id and Wikidata) first, then one Web Search query. Both are untrusted text; only extracted facts and source addresses are stored.
- A TMDB `black and white` keyword adds `color: чёрно-белый` to the facts of call 2; the model decides what it means for the rating (there is no cap in code). TMDB does not mark every black-and-white film, so a missing keyword is unknown, not colour. The fact is read on every computation and is not stored, so cached research stays valid. Stored predictions are not recalculated by this.
- The search answer is read as `{items:[{url,title,description}]}`. Any other shape stops the run as `api_error`; a search that yields no text is logged as `prediction_search_empty`.
- The code, not the model, derives confidence, evidence and provenance. The target Film's own rating is never an input.
- **Dimensions.** The facts call asks for all 21 execution dimensions of fingerprint schema 2. The 13 general ones are always stored (`unknown` or, where the contract allows, `not_applicable`). The 8 genre ones are optional and have no `not_applicable`: the model is asked for them only for a Film of that genre, and one without a concrete value is omitted. Declared confidence counts unknown general dimensions only.
- **Schema 2 ([ADR 0324](../adr/0324-fingerprint-schema-2-adds-three-plot-mechanics.md)).** The facts call also offers the plot mechanics `world_discovery`, `causal_mosaic` and `hidden_design`, each with its definition. Every schema 1 fingerprint, from any producer, is stale. The executor prompt version `px-3` is part of the research digest, so research stored by an earlier prompt is read again. A run opened under another contract has its submit refused (`contract_changed`); the executor closes it as `runner_aborted` with no retry attempt consumed.
- **Claim sources.** The model names a source for every mechanic and value: a numbered excerpt, the Wikipedia article, the metadata, or its own knowledge. An excerpt or the article is `web_research` with its address, metadata is `metadata` (mechanics only; a value resting on metadata alone becomes `unknown`), and anything else, including a source that was not read, is `model_knowledge` with `low`. The declared confidence is `low` when more than half of the concrete general values rest on the model's knowledge.
- **Access.** The evidence contract has no field for how much of a page was read and no separate value for Wikipedia. That is recorded only in `assessment.sources.access`: `full_text`, `partial_text` for an article cut at the input limit, `search_snippet` for search results.
- A prediction over a reused fingerprint takes that fingerprint's confidence; the current run's research does not change it, and its evidence stays the stored one.
- Stored facts are reused while the metadata digest and model are unchanged, so a profile change repeats only call 2. The digest also carries a search version; raising it makes each Film's research be read again when the Film is next computed (it does not queue any Film).
- A source or model that cannot answer (empty balance, limit, outage) stops the run and leaves the Film unsubmitted. An unreadable answer is submitted as a validation failure and takes the usual retry backoff.

## Queue writes

On the legacy route (not while `film_id` serves) the prediction runner and the owner reconcile are the writers of the queue object `enrichment/prediction-queue.json`. Every writer, with or without a lease, goes through the same conditional write ([ADR 0064](../adr/0064-prediction-queue-conditional-writes.md), Accepted 2026-10-31).

```mermaid
flowchart TD
    runner["Prediction runner:<br/>batch start rebuilds;<br/>batch submit, complete<br/>advance the stored queue"]
    reconcile["Owner queue<br/>reconcile"]
    read["Read the queue<br/>and its etag"]
    kind{"Rebuild, or<br/>record one change?"}
    inputs["Read profile, derived view index,<br/>catalogue; published programme<br/>if the queue's generation differs"]
    build["Rebuild membership;<br/>carry retries including exhausted holds,<br/>last batch and counters from the queue read"]
    amend["Apply the run's<br/>bookkeeping, if any"]
    change["Apply the change to<br/>the queue read; retry records<br/>only grow; written films<br/>leave the queue"]
    fence["Renew the caller's lease,<br/>if it holds one"]
    put{"Commit the queue:<br/>D1 generation when the schema v7 marker is d1,<br/>otherwise the object etag"}
    done["Queue written"]
    again["Short pause,<br/>start again"]
    conflict["prediction_queue_conflict:<br/>this caller writes nothing"]
    marked["Runner retry: the run record<br/>keeps it marked; the stop, else<br/>the next start, writes it first;<br/>until then no run starts"]
    intents[("D1 recovery intents<br/>and revision (ADR 0165);<br/>no tables until 0024")]
    closed["Installed store unreadable<br/>or partial: fail closed,<br/>this caller writes nothing"]
    bridge["Canonical Film bridge (D1):<br/>stored id of every owner-cohort film<br/>to its catalogue key (ADR 0201)"]
    runner --> read
    reconcile --> read
    read --> kind
    kind -->|rebuild| inputs
    inputs --> build
    build --> amend
    amend --> fence
    fence --> put
    kind -->|retry record<br/>or idle check| change
    change --> put
    put -->|yes| done
    put -->|no, attempts left| again
    again -.->|re-read| read
    put -->|no, after 5 attempts| conflict
    conflict -.->|runner failure| marked
    intents -.->|revision moved:<br/>recovery_changed| kind
    intents -.->|a denied version<br/>is not current| build
    intents -.->|read fails| closed
    intents -.->|stored ids| bridge
    bridge -.->|film keeps its<br/>stored id| build
    bridge -.->|read fails| closed
```

The runner's batch submit and `complete` take the left branch only when the stored queue fails the advance gate (another programme, profile, contract or registry); otherwise they read the stored queue and record one change, so a Discovery chunk that moves the Discovery generation cannot fail them ([ADR 0113](../adr/0113-prediction-runner-advances-persisted-queue.md)). A conflict means another writer committed after this one read the queue. While the marker is not `d1`, that commit is the object etag. On schema version 7 or newer while this domain is installed and the marker is still `r2`, the writer records an intent with the generation claim and deletes it only after the put returns. A put that throws keeps the intent. A queue or lease head captured before these tables existed does not put after the marker is `d1`; the caller opens the head again. A load or activation that still sees the intent does not copy the snapshot. When the schema v7 marker is `d1`, the condition is the D1 generation, and the object is the mirror. The writer starts again from the stored queue, so no retry record, batch summary or counter is lost. A writer holding an older programme or profile cannot overwrite a newer queue. A put that throws has an unknown outcome and is not repeated. A runner failure is saved on the run record before the queue write, so a write that fails every attempt leaves it marked, not lost. The run's stop writes it again. If that fails too, the next start writes it before acquiring the runner lease, or starts nothing. Each caller's handling of `prediction_queue_conflict` is in the [runner reference](../reference/api/prediction-runner.md#queue-writes). Leases still serialize runs; they are not what keeps the queue consistent.

A submit writes no view-index entry: the view index is always derived from the D1 prediction rows ([view index contract](../reference/domain/view-index-read-model.md), [ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)), and the queue rebuild reads that derived index. `updateViewIndex` is removed. The [queue ADR](../adr/0015-queued-prediction-recovery.md) specifies hot priority, lease and retry limits. [Actual ratings](../reference/api/enrichment.md) remain independent evidence, not an answer passed into model prompts. The confirmed `watched` and `actualRating` values the catalogue exclusion reads follow the ratings marker ([ADR 0084](../adr/0084-d1-authoritative-ratings.md), Proposed). They come from the relational Personal facts; where that marker is not `d1` with cutover `open` the read refuses (503) instead of serving a raw object. These diagrams do not change. No prediction run was started to draw this diagram.

### Scoped recovery intent is a rebuild input, not a queue writer (ADR 0165, Accepted)

An owner-confirmed recovery intent ([ADR 0165](../adr/0165-scoped-prediction-recovery-intent.md); [contract](../reference/api/admin-actions.md#scoped-prediction-recovery-intent)) is stored in D1 (`prediction_recovery_*`, migration `0024`, applied to production on 18 Nov 2026; [evidence](../evidence/d1-migration/air-478-0024-apply-2026-11-18.md)). It does not appear among the queue writers above because it never writes the queue: the owner-only confirm writes intent rows only, and the freshness rule reads them as one more input of every rebuild and of the runner's per-film checks. A denied version makes the film outstanding at the next ordinary rebuild (the advance gate answers `recovery_changed` when the intent revision moved), so the ordinary lane, priority, retry budget, lease and batch v2 validation apply. The first new version the runner commits satisfies the intent. In the diagram the intent store is a read-only input (dotted): its revision feeds the rebuild decision and its denied versions feed the rebuild; it has no edge into the commit. An installed store that cannot be read, or a partial table set, ends the caller's attempt before any queue write, so a recovery film's retry record is never dropped on an unreadable answer; only the absent migration reads as no intents.


### A recovered film keeps its stored id as the queue key ([ADR 0201](../adr/0201-recovery-admits-stored-letterboxd-id-via-catalog-film.md), Accepted)

A film the owner watched leaves the watchlist, so the admitted catalogue holds it as `tmdb_<n>` while its prediction pointer, fingerprint and lineage stay under the stored Letterboxd id. During a rebuild the queue reads the stored ids of every film an owner cohort ever named (active, settled or cancelled; at most 1000, over that the rebuild fails closed) and resolves each through the canonical Film bridge (trusted claims only, no title or year matching, eight reads at a time). A verified negative (absent, retired or conflicting identity) leaves the film unaliased; any other read failure is thrown and nothing is saved. The catalogue film is then presented under its stored id, so the derived index, the intent overlay and the manifest agree on one key, and the film is never turned back into a second `tmdb_<n>` film when its intent expires. The owner-only preview admits a film against the same membership the rebuild uses (the live D1 watchlist snapshot over the completed programme, [ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md)), not against the published programme, so a film that left the watchlist and is still in the published programme under its Letterboxd id is admitted by its current catalogue key; an unreadable membership fails the preview closed. The same alias rule admits a stored id in the owner-only preview and resolves its metadata in the batch read (`readFilmsById`). Films with no current catalogue entry are not admitted by it.

### Recovery slots in the batch manifest (ADR 0197, Accepted)

The selection step of the batch start ([ADR 0197](../adr/0197-recovery-slots-in-the-ordinary-batch-manifest.md)) reads the same intent overlay as the freshness rule. Before the ordinary hot-first order it fills at most `max(1, floor(N * 0.4))` of the `N` manifest slots (none for `N = 1`) with films that have an active, owner-confirmed intent and are queued in either lane, oldest confirmed cohort first, each only while its stored version is still the one the intent denies. The ordinary order then fills the remaining slots, with the fingerprint migration share applied to those; the quota is a hard cap, so films with an active intent that did not take a recovery slot stay out of the ordinary fill, and recovery probing has its own read bound. The selection reads the queue and writes nothing: lane, priority, retry records and queue membership are the rebuild's own, and the lease, validation, durable hold, idempotent submit and immutable lineage that follow the manifest are unchanged. Retry backoff and an exhausted budget are never bypassed, a pinned call is not reordered, and an unreadable recovery store ends the start before any manifest. The sequence above shows the preflight; the share is a rule inside its selection step, so no other diagram changes.

## Target prediction ownership (Accepted target, [ADR 0237](../adr/0237-d1-native-target-architecture.md); not current behavior)

The pipeline above describes current behavior. The accepted target has one logical current prediction per canonical Film, read and written by `film.id`, independent of a personal rating and of an EPG show. Historical storage holders are used to reconcile into that one prediction and are not a normal planner input. The detailed ownership and transition contract belongs to a separate prediction ownership decision; this section fixes only the boundary.

```mermaid
flowchart TD
    film[("Canonical Film: film.id")]
    meta["Film metadata: targeted read by film.id"]
    current[("One current prediction per Film, with lineage")]
    select["Selection: derived from indexed facts for the chosen Films"]
    rating["Personal rating: not required"]
    epg["EPG show: priority only, not required"]
    holders["Historical holders: reconciliation and lineage only"]
    film --> meta --> select --> current
    holders -.-> current
    rating -.->|"not a precondition"| select
    epg -.->|"priority"| select
    classDef future fill:#fff3de,stroke:#a56c2b,color:#42300e
    class holders future
```

## Accepted D1-native target (ADR 0245, Accepted, not delivered)

[ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) is **Accepted** (2026-12-05) as design only: the runtime is unchanged until its cards deliver it. Delivered so far as dormant modules with no live caller: the relational repository ([P2](../reference/data/film-prediction-repository.md)), the computed selection planner ([P5](../reference/data/film-prediction-selection.md), AIR-885), the runner and submit contract ([P6](../reference/data/film-prediction-runner.md), AIR-886), the availability relations of gate X3 by `film.id` ([contract](../reference/data/film-prediction-selection.md), AIR-854, not in the bundle and not an acceptance of X3), and the computed diagnostics reader for the ordinary queue consumers ([P17d](../evidence/prediction/air-920-p17d-computed-diagnostics-2026-12-12.md), AIR-920). Since P17e ([AIR-921](../evidence/prediction/air-921-p17e-bundle-integration-2026-12-13.md)) the readers of P17a–d, the read facade, the repository's read projection and the planner are in the Worker bundle behind ONE route seam (`PredictionWiring`, `scripts/bundle-scope.mjs`). The seam answers `legacy` and supplies no planner providers until P11 replaces it with the persisted marker seam. Every ordinary reader therefore still reads the legacy authority, and the diagrams below are unchanged. Under a non-`legacy` route no ordinary reader reads the old authority: it answers from `film.id`, or with a typed refusal where P11 or an open decision is still missing. Everything above this section is the current contract. The two diagrams below separate **current** (traced at `main` `2c5a063`, [trace](../evidence/prediction/air-768-actual-state-trace-2026-12-05.md)) from **target** (accepted, not delivered). Neither is a production-state claim. The target diagram summarizes the priority groups; the normative P2/U1 order is Hot, Watchlist, proven unwatched, unknown, then proven watched (ADR 0245 decision 6).

**Before cutover (historical; AIR-892 removed this runner, its queue writers and `queue/reconcile`).** The queue is one JSON document rebuilt from the whole catalog, programme and view index and rewritten whole; selection reads it whole; model input comes from the EPG programme copy or the admission payload; predictions are owned by a legacy storage key and their bodies are verified in R2 on every save.

```mermaid
flowchart TD
    subgraph writers["Queue writers"]
        w1["Runner settle and retry"]
        w4["queue/reconcile"]
    end
    doc[("prediction_queue: one JSON document, chunks rewritten whole")]
    r2m[("R2 mirrors: queue, predictions.json, fingerprint.json")]
    sel["Batch start: decode whole document, take hot lane else cold lane"]
    prog["programme.json or admission payload or watchlist.json: model metadata"]
    man[("Manifest and stage in D1")]
    sub["Submit: verify R2 bodies, one guarded D1 batch"]
    ptr[("Pointer, fingerprint, lineage keyed by storage key")]
    bod[("R2 immutable bodies keyed by storage key")]
    writers --> doc
    doc -.-> r2m
    doc --> sel
    prog --> sel
    sel --> man
    man --> sub
    sub --> ptr
    sub --> bod
    bod -.->|"read to verify on save and read"| sub
```

**Target (proposed).** No stored queue. Selection is an indexed, bounded read of facts owned by their domains. One current prediction per `film.id`; versions, fingerprints, profile versions and assessments are D1 rows written in one guarded batch; historical holders are reconciled once into evidence by a deterministic comparator.

```mermaid
flowchart TD
    film[("Canonical Film: film.id, typed identity, metadata, credits")]
    avail[("Availability: last authoritative publication, by film.id")]
    wl[("Watchlist membership, by film.id")]
    pers[("Personal watched fact, by film.id, or unknown")]
    ctl[("Control: retry or hold, lease, epoch, recovery intents")]
    plan["Selection planner: ready predicate in SQL, categories Hot, Watchlist, Unwatched, Watched, composition R2 and M2, bounded candidate page"]
    man[("Manifest and stage in D1")]
    sub["Submit: one guarded D1 batch, version rows, pointer move, lineage"]
    cur[("Current pointer per film.id, versions, fingerprints, lineage, input basis")]
    rec["Reconciler, one time: version-level inventory, comparator, parity report"]
    hold[("Historical holders and R2 objects: evidence only")]
    film --> plan
    avail --> plan
    wl --> plan
    pers -.-> plan
    ctl --> plan
    cur --> plan
    plan --> man
    man --> sub
    sub --> cur
    hold --> rec
    rec --> cur
```

The selection order and the composition of a manifest (strict category priority, missing before refresh within a category, a protected recovery share with work-conserving fill, a migration share with work-conserving fill) are decisions 6 of the ADR. The delivery graph and the cutover boundary are its decisions 12 and 16.
