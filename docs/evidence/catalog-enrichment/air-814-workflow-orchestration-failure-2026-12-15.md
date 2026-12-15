# AIR-814: a D1 error outside the drain step ended the Workflow instance (15 Dec 2026)

**Status:** offline fault-injection evidence plus bounded read-only production observations (Workflow instance `GET`, tick `SELECT`). No production write, flag, Task, migration, lease, retry or manual run. The behaviour described under "Fix" is delivered by the PR that adds this file; its production effect is not claimed here and is observed naturally afterwards.

## What was observed (read-only, 15 Dec 2026)

- Seven ticks of the 24 hours after 12:44Z 14 Dec stayed `started` (`ce-6066-2`, `6232-2`, `6233-1`, `6276-2`, `6276-3`, `6290-0`, `6293-0`). Six of the seven instances (6066, 6232, 6233, 6276, 6290, 6293) were read with the Cloudflare Workflows instance `GET`.
- All six ended `errored` with the raw `D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.` No step failed and none retried: every `drain-N-1` step was `success`, and the instance ended **100 to 240 ms after its last successful step** (6290: step end 20:14:48.308Z, instance end 20:14:48.548Z). The instance error has no stack and no phase.
- The drain callback already turns the same error into `error_backoff` (`doStep` callback, `catch` around `recordVersionWitness` and `drain`), `deliverOwed` is best effort, and `readControl` wraps its failure as `film_person_unavailable`. The raw error therefore came from an orchestration call outside the step callback that is not wrapped: the initial run-record read, a run-record read or compare-and-swap (`settle`, the handover swap), or a runnable re-check. The exact call is not proven and no stack-level root cause is claimed. Two earlier errored instances in the first catch-up window ended with `film_person_unavailable`, the `readControl` wrapper of the same overload: the control read escaped the same way.
- The orphan tick is a separate failure boundary: the step that returned `error_backoff` after an overload did not close its tick row, and the instance then ended. Under ADR 0247 a tick report is best effort and a missing tick means unknown totals; nothing here closes or rewrites such a tick.
- Cost of one such end: the successor started 10 to 12 minutes later (`ce-6290-0` 20:14:46Z to `ce-6291-0` 20:26:38Z), because the dead instance's drainer lease and the run-record grace delay the reconcile.

## Fix (one existing semantics for orchestration calls)

`run` in `src/catalog-enrichment-workflow.js` now treats a failure of an orchestration call like the failure of the drain step:

1. The call runs under a guard that logs one `catalog_enrichment_orchestration_failed` event (fixed `phase`, instance, round, `class` of `d1_overloaded`, `d1_error` or `other`; never the message; no D1 write).
2. The instance holds on the existing 1, 5, 15, 60 minute tiers with a `hold-N` platform event wait. The wait writes nothing, so it does not depend on a successful park write, and a kick ends it early. The next round reads control and the run record afresh.
3. Nothing is repeated blindly: no compare-and-swap, create or drain step is retried; committed work is not replayed; a successor, owner or version witness is never overwritten.
4. A handover swap with an unknown outcome (committed, reply lost) is decided by a fresh readback of the run record after the hold: if the record names the successor, the successor is created (idempotent by id); if not, the instance decides again; if the readback cannot be read, the instance ends as `handover_unconfirmed` and the standing recovery (reconcile and `kick`) takes over.
5. An unreadable re-check is unknown: it never seals and never answers `idle`.
6. No scheduler, queue, permanent pause, schema, tick state or flag is added. The orchestration hold counter resets with every drain step that did not end in `error_backoff`; the 64-round cap bounds a repeated outage.

## Proof

`tests/catalog-enrichment-workflow-orchestration-failure.mjs` (core) injects the production error on the real migrated schema, with the statement not executed (`before`) and executed and committed with the reply lost (`after`): the control read, the initial run-record read, the retire, the idle re-check, the handover swap and its readback, the park, the park re-check and the hold park. It asserts that `run` resolves, the phase is logged without the message, the hold is the first tier and writes nothing, the held work completes afterwards, the handover swap reached the database exactly once and the successor is created exactly once, an unreadable readback creates nothing and the kick recovers the chain, a pause seen on the fresh read retires the instance, and a permanent control outage ends after 64 rounds with the tiers 1, 5, 15, 60, 60 minutes, no upstream call and no work. Against the previous `run` the first fault case fails (the instance throws `film_person_unavailable`). The existing `catalog-enrichment-workflow`, `-activation`, `-d1-delivery`, `-episode-d1`, `-events` and `event-publication-s2` suites pass unchanged. The healthy path adds no statement, no upstream call, no hold and no log (a try/catch only).

## Not proven and limits

- Which call threw in production, and whether the hold on the first tier is enough to clear a 10-second overload window in every case: the log of the next occurrence names the phase.
- That this removes every orphan tick: an orphan also arises when the drain step's own tick close fails under storage unavailability, which this change deliberately leaves unknown.
- A replayed instance body (after a platform restart) re-evaluates its non-step reads; as before, a hold taken in the original run is not a recorded step result.
- No production effect is claimed: natural acceptance is the next ordinary instances and, when an overload occurs, the logged phase and a hold instead of an `errored` instance.
