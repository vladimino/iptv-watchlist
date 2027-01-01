# Prediction expired-lease settlement

A prediction run whose runner lease has expired is **shown** by `GET /api/enrichment/status`, `GET /api/enrichment/runs` and `GET /api/enrichment/status` as `interrupted` / `lease_expired` (a record that carries its own `stopReason` keeps it; one that never held a lease shows `runner_aborted`). Those reads compute that from the D1 run record, the runner lease and the clock. They do not rewrite the run, the diagnostic object or the journal ([ADR 0107](../../adr/0107-get-head-read-side-effect-boundary.md), [AIR-415](https://trello.com/c/NHyIKM6z)).

A start (`POST /api/enrichment/batch/start`) still marks the previous lease holder interrupted when it recovers that `runId`. The historic R2 diagnostic rows under `enrichment/run-diagnostics/` are no longer read or settled (AIR-892) and were [deleted on 31 December 2026](../../evidence/prediction/air-1304-r2-queue-and-run-diagnostics-deletion-2026-12-31.md).

Do not probe production status or runs to “heal” a stall. Do not invent a new cron, Task or owner command for this. Delivery of a run event that did not reach the Events Log is a different repair with the same owner: the next `POST /api/enrichment/batch/start` delivers it under the writer lease, and `GET /api/events` never does ([events](../../reference/domain/events.md#delivery-of-prediction-run-events), [AIR-416](https://trello.com/c/f7FX4Elk)). `eventOutbox.quarantined` above zero in the status read means an event failed eight deliveries and stays stored but unpublished; replaying it is a separate owner-approved operation, not a probe.

Rollback of the Worker code restores start-path settlement of a 100-key page; it does not un-write a run that a start or complete already persisted.
