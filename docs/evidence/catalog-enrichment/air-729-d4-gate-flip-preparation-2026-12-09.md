# AIR-729 (ADR 0244 node D4): preparation of the reversible `measure_gate` require flip, 9 Dec 2026

**Scope of this record.** Offline preparation only. **No production read or write was made by this work**: no `SELECT`, no Cloudflare call, no flag, migration, Task, Access, R2 or D1 write, and the gate was not touched. It records what was built and proven offline, what the starting point from the card is, and the exact GO envelope. It is not a preflight and not a GO. The apply evidence (flip, readback, accounting) is a separate record written only after an owner GO.

## Starting point (from the card handoff, not a fresh read)

Last independent readback after #1404, as quoted in the [AIR-729 handoff](https://trello.com/c/1SPZCI0O): schema v72, 724/724 earlier receipts verified, `measure_gate` `off`, revisions 1, serving Worker `43937eac` at 100 % at 15:38 Madrid. D2 ([AIR-726](https://trello.com/c/vohj09bc)) and D3 ([AIR-727](https://trello.com/c/Cm3N2hHa)) are Done. Every revision and the serving version must be read again immediately before any permitted execution.

## What was delivered (no new mechanism)

| Item | Where |
| --- | --- |
| Dormant owner-only operator: read-only `--status`, one compare-and-set `--set-gate require|off` on the existing control row | `scripts/measure-gate-production.mjs` |
| Offline proof over the real migration chain | `tests/film-enrichment-d4-gate-flip.mjs` (core suite) |
| Activation, rollback, GO envelope and stop conditions | [receipt-effect-measurement-apply runbook, gate flip section](../../runbooks/receipt-effect-measurement-apply.md) |
| Control contract | [D1 schema contract, receipt effect measurement](../../reference/data/d1-schema.md) |

No migration, table, trigger, ledger, flag or runtime orchestration is added; the statement uses the 0049 revision rule and the 0063 gate counter trigger exactly as they are.

## Offline proof (real chain, sqlite3 stand-in)

| Claim | Proof |
| --- | --- |
| Exact transition | `off → require` changes `measure_gate`, raises `measure_gate_revision` and `revision` by one each, sets only `updated_at` / `updated_by`; `mode` and every receipt, revision, history, field, command row and the schema version are equal before and after. |
| One approved transition, no blind retry | One batch; a replay (same or fresh pins) is refused `already_require` with zero batches; a lost response with an unchanged readback is `write_uncertain`; a lost response whose readback shows the exact expected state is a readback-proven `committed`. |
| Fail closed | Stale mode, control revision and gate revision refused; schema 62 and 71 refused `schema_below_72`; a dropped 0063 gate trigger, witness trigger or 0072 trigger is `partial_schema`; a doubled or unreadable control read is `control_row_unexpected`, `not_singleton` or `unknown_state`; all with zero batches. A control revision moved between read and statement matches no row (`not_applied`, gate unchanged, `retry: false`). |
| In-flight old-code batch | Under `require` a scoped applied UPDATE without a measurement, in one batch with its film effect, is rejected whole (`canonical_receipt_measure_required`): the receipt stays `pending` and the effect row does not exist. |
| Compatible writers | A measured receipt (witness at the exact revision, live mode and revision, zero vector), an exact settle of a failed scoped receipt and an unscoped `film_sync_state` receipt commit under `require`; a measured batch carrying the pre-flip control revision is refused by the fence. Writer-level proofs (measured plans, no-metadata zero vector, legacy path, race) remain in `tests/film-enrichment-d3-measured-writer.mjs` and `tests/film-enrichment-d1-measurement.mjs`; none was duplicated. |
| Rollback | `require → off` with the then-live pins: gate `off`, gate revision `+1`, revision `+1`, no receipt rewritten, and the legacy applied UPDATE commits again. |
| Scoped writer completeness | `tests/film-enrichment-d0-boundary.mjs` (inventory of the scoped writers by origin and operation, the reconcile path, the unscoped owner route) is unchanged and still the proof; the operator adds none. |

## What is not proven here (limits)

- The live Worker, Workflow-instance and active-writer version compatibility (EPG, Catalog Enrichment, Producer, D6 catch-up AIR-814) is a Controller read-only inventory immediately before a GO ([runbook](../../runbooks/receipt-effect-measurement-apply.md)); it was not read.
- The production identity and bookmark path of the operator is the one proven for the 0063 operator (same shared adapter); this test drives the operator through an injected binding.
- `rows_written` of the flip is unavailable from the shared adapter; it is a measurement, not a threshold.
- Rollback floor: gate off first, then code only to 0072-compatible versions (#1364 or later). A production rollback is a separate owner GO.

## GO envelope still required

The owner decision for `off → require` names the operation, the exact pins read live, the pinned serving deployment, the operator token and the merged operator commit; see the runbook. Merging this preparation authorizes nothing.
