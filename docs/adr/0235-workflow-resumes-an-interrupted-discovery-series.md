# ADR 0235: The Discovery Workflow resumes an interrupted series on the same generation

**Status:** Proposed
**Date:** 2026-11-30
**Related work:** [AIR-744](https://trello.com/c/LDuOWUZn), [ADR 0088](0088-guarded-interrupted-discovery-recovery.md), [ADR 0089](0089-shared-orchestration-reliability-contract.md)
**Supersedes:** On acceptance, the Workflow half of ADR 0088 decisions 1 and 5. The HTTP confirm stays refused. ADR 0088's proof gate is unchanged.

## Context

On 30 November 2026 the Discovery instance `discovery_c9e2365f0e41465fb30198f41bcbaa77_20` (version `621a858b-322b-4bbc-88a5-6da8b18ba984`) ended `complete` at 20:38:33 UTC. Chunk steps 31, 40 and 45 each died on attempt 1 with `Worker exceeded memory limit`. The platform retried each step; the retry found the dead hop's lease and answered `busy`. The following owned chunk saved `paused` / `interrupted` (`checked` 0, not useful progress). The next plan returned `stop` / `interrupted`, and every later reconcile treated that continuation as a terminal stop until the next EPG commit. The stored recovery gate was already `eligible` (`cheap_pass`, budget 9). The allocation inside the chunk was not measured.

ADR 0088 keeps every ordinary caller, including the Workflow, on `stop` and reserves one HTTP confirm. ADR 0089 already says the Workflow applies the interruption proof itself. HTTP callers must stay a stop.

## Decision

1. **HTTP stays a stop.** `epg_sync_step` and `POST /api/enrichment/discovery/resolve`, with or without `recovery: "interrupted"`, still run no chunk. `force` is unchanged.
2. **The Workflow asks the existing gate.** When the continuation is `paused` / `interrupted` with a positive budget, `workflowPlan` returns `recover`. The instance runs one chunk with `recoverInterrupted` only when `assessInterruptedRecovery` is `eligible`. That chunk still carries `interruptions` one below the fail-closed limit, so a death before the checkpoint stops the series again.
3. **No retry in the invocation that just died.** Saving `interrupted` arms the existing Workflow successor backoff and ends the instance. That backoff is 1, 5, 15 and 60 minutes, the same schedule a killed instance already uses, because a platform kill is not a fence collision that clears in seconds. The first resume is not one minute after the kill: the instance arms the first delay and exits, and the fast tick (every two minutes, avoiding minute 0) starts the successor only once `dueAt` has passed, so the first chunk waits the remainder of that one minute plus at most one fast-tick interval. Later attempts wait five, fifteen and sixty minutes, each plus at most one fast-tick interval. This is not a promise that recovery happens within 1–3 minutes. Four deaths of a recovery chunk quarantine the series as `recovery_exhausted`. A refusal that can still clear (live lease, backoff, loading or unreadable authority, EPG not complete) waits the first minute and does not spend an attempt. Any other refusal, including a refusal `advanceDiscovery` returns after the preliminary gate, sets `recovery.hold` and starts no successor until a new EPG generation. A lost compare-and-swap of that wait or hold is retried by the same owner compare-and-swap. A later fast tick that still sees the same noted hop writes the same wait or hold without spending an attempt, or, once that blocker has cleared, admits the same attempt again so the real gate can run. A continuation that names a different hop from the one noted before the chunk is a landed interruption and spends an attempt even when the progress write was lost. A record with no note has not run that chunk and does not spend an attempt. A delay that is already armed stays where it is when the final stop write is lost. An instance the platform reports errored or terminated still spends an attempt. The invocation statement cap and the 20-chunk instance cap still roll an ordinary or still-pending recovery over, and that successor keeps `dueAt`. A quarantined recovery and a held refusal are read before the plan: they stop the instance and start no successor, including when the exhausting checkpoint lands exactly on either cap. After four killing recovery chunks the series stays `recovery_exhausted` until a new EPG generation. A hold waits for the same generation change. A retryable refusal waits one minute and does not spend an attempt.
4. **No new store, flag, cron or scheduler.** The receipt is the continuation checkpoint and the Workflow recovery object that already exists.

Once accepted, this record authorizes the Workflow behaviour above. It does not authorize a production chunk, a lease reset, a Workflow start, a flag, a migration, or a change to the Worker memory limit. The memory kill is the recorded cause of the 30 November series; this record does not claim a heap fix.

## Consequences

An interrupted series with an eligible, already-armed checkpoint resumes on the same generation without the next EPG commit once `dueAt` has passed, on the next fast tick. A record that has not been armed yet takes one extra backoff before that. Admission, lease and other retryable refusals wait and do not have a fixed resume time. A chunk that keeps killing its isolate stops after four resumes with a named exhaustion until the next EPG generation, and so does a refusal that cannot clear. Code rollback restores the stop-until-next-EPG behaviour and does not rewrite D1 or R2.

## Evidence

- [AIR-744 read-only Workflow history, 30 November 2026](../evidence/discovery/air-744-interrupted-oom-2026-11-30.md)
