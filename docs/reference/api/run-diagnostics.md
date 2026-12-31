# Prediction-runner step diagnostics — contract

[AIR-88](https://trello.com/c/xWA4evuk) records what the Worker attempted, what response it formed, and what the caller later reports. [AIR-87](https://trello.com/c/aeimvOxq) stays closed. Its historical `api_error` (`b9b8e90e-0f64-4217-9de2-0c42ea0da10a`, `firstNextAt` set, `firstSubmitAt` null, `added` 0) is not rewritten or explained by this telemetry. [AIR-82](../../evidence/prediction/air-82-prediction-rca.md) owned the `queue_empty` / outstanding-pending mismatch; that change did not alter queue membership, retry delay, or completion codes.

## Retired

The step diagnostics were written by the legacy runner, which [AIR-892](https://trello.com/c/WAA8ncQs) removed. The stored objects were [deleted on 31 December 2026](../../evidence/prediction/air-1304-r2-queue-and-run-diagnostics-deletion-2026-12-31.md). The Worker neither writes nor reads `enrichment/run-diagnostics/`: `GET /api/enrichment/status` has no `diagnostics` field, and its `recentRuns`, like `GET /api/enrichment/runs`, lists the D1 run records (`prediction_run`). A `running` row that does not hold the live runner lease is shown as `interrupted`; nothing is written. Outside D1 authority both lists are empty.

**Row shape.** A listed row is the run summary, not the old diagnostic row:

| Old diagnostic row | Listed row |
| --- | --- |
| `endedAt` | `finishedAt`; `null` for an interrupted run, since nothing recorded its end |
| `state`: `running`, `completed`, `blocked`, `interrupted`, `failed` | `state`: the run record's own `status` (for example `complete`, `partial`), `running` only under the live lease, else `interrupted` |
| `stopReason` of an expired run | the record's `stopReason`, else `lease_expired`, or `runner_aborted` when it never held a lease |
| `steps`, `serverFault`, `callerFault`, `itemValidation`, `attribution`, `delivery` | not served |

`recentRuns` leaves out `running` rows and holds at most 10 of the newest 20 records. The `film_id` runner records no caller fault or server step ([ADR 0325](../../adr/0325-the-film-id-runner-keeps-only-the-profile-fence.md)). Stored objects stay in place; deleting them needs a separate owner decision.

The correlation id is `X-Request-Id` when it matches `^[A-Za-z0-9_-]{1,80}$`; otherwise the Worker generates one. The same value is returned as JSON `requestId` and the `X-Request-Id` response header.
