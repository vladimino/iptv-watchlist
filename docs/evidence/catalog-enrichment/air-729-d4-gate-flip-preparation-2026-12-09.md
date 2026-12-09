# AIR-729 (ADR 0244 node D4): preparation of the reversible `measure_gate` require flip, 9 Dec 2026

**Scope of this record.** Offline preparation only. **No production read or write was made by this work**: no `SELECT`, no Cloudflare call, no flag, migration, Task, Access, R2 or D1 write, and the gate was not touched. It records what was built and proven offline, what the starting point from the card is, and the exact GO envelope. It is not a preflight and not a GO. The apply evidence (flip, readback, accounting) is a separate record written only after an owner GO.

## Starting point (from the card handoff, not a fresh read)

Last independent readback after #1404, as quoted in the [AIR-729 handoff](https://trello.com/c/1SPZCI0O): schema v72 with 724/724 previously verified schema definitions, `measure_gate` `off` with **gate revision 1** (only the gate revision was read in that check; the control `revision` was not), serving Worker `43937eac` at 100 % at 15:38 Madrid. D2 ([AIR-726](https://trello.com/c/vohj09bc)) and D3 ([AIR-727](https://trello.com/c/Cm3N2hHa)) are Done. Every revision, the schema version and the serving version must be read again immediately before any permitted execution.

## What was delivered (no new mechanism)

| Item | Where |
| --- | --- |
| Dormant owner-only operator: read-only `--status`, one compare-and-set `--set-gate require|off` on the existing control row | `scripts/measure-gate-production.mjs` |
| Offline proof over the real migration chain | `tests/film-enrichment-d4-gate-flip.mjs` (core suite) |
| Activation, rollback, GO envelope and stop conditions | [receipt-effect-measurement-apply runbook, gate flip section](../../runbooks/receipt-effect-measurement-apply.md) |
| Control contract | [D1 schema contract, receipt effect measurement](../../reference/data/d1-schema.md) |

No migration, table, trigger, ledger, flag or runtime orchestration is added; the statement uses the 0049 revision rule and the 0063 gate counter trigger exactly as they are. The preparation was corrected after the owner review of exact head `65b707ae` (schema capability by pinned definitions, attributable outcome, append-only versus mutable counts, the active-writer evidence boundary).

## Offline proof (real chain, sqlite3 stand-in)

| Claim | Proof |
| --- | --- |
| Exact definitions | 24 pinned object fingerprints equal the chain reference and a database built from the real chain; refused: a same-name trigger of another definition (gate counter, witness, 0049 control guard, history guard), a removed predecessor guard, a replaced index, a wrong table shape, a duplicated catalog row, a later migration that changed a relevant object, a version drift between the preflight and the statement. A later version with intact objects is accepted only with its exact version pinned. |
| Exact transition | `off → require` changes `measure_gate`, raises `measure_gate_revision` and `revision` by one each, sets only `updated_at` / `updated_by`; `mode` and every receipt, revision, history, field and command row and the schema version are equal before and after; the statement is one `UPDATE` of one table (static assertion). |
| Attributable outcome | Committed only for the exact expected row (this operation's timestamp and token, cardinality one), also after a lost or wrapped response. Unproved (`write_uncertain`, `retry: false`, request, before and after kept): lost or wrapped response with an unchanged state, the same gate and revisions with another token or timestamp, an extra revision, a concurrent control change, a missing or unreadable control row or readback, a pinned definition changed in the same window. `not_applied` only for the proven zero effect (known response, state equal to the before image). One batch in every case. |
| Counters by lifecycle | A legitimate concurrent decrease of a mutable row count (`film_metadata_owner_release`) does not make a committed flip uncertain; a lower append-only count is reported as unproved. |
| Replay and stale | A replay is refused `already_require` with zero batches; stale mode, control revision, gate revision and schema version, schema 62 and 71, partial schemas, doubled or unreadable control reads are refused with zero batches. |
| In-flight old-code batch | Under `require` a scoped applied UPDATE without a measurement, in one batch with its film effect, is rejected whole (`canonical_receipt_measure_required`): the receipt does not become applied and the effect row does not exist. |
| Compatible writers | A measured receipt (witness at the exact revision, live mode and revision, zero vector), an exact settle of a failed scoped receipt, an **unmeasured/mode_off receipt with the provenance mode `off`** and an unscoped `film_sync_state` receipt commit under `require`; a batch carrying the pre-flip control revision is refused by the fence. Writer-level proofs (measured plans, no-metadata zero vector, legacy path, race) remain in `tests/film-enrichment-d3-measured-writer.mjs` and `tests/film-enrichment-d1-measurement.mjs`; none was duplicated. |
| Rollback | `require → off` with the then-live pins: gate `off`, gate revision `+1`, revision `+1`, no receipt rewritten, and the legacy applied UPDATE commits again. |
| Scoped writer completeness | `tests/film-enrichment-d0-boundary.mjs` (inventory of the scoped writers by origin and operation, the reconcile path, the unscoped owner route) is unchanged and still the proof; the operator adds none. |

## What is not proven here (limits)

- The live Worker, Workflow-instance and active-writer compatibility (EPG, Catalog Enrichment, Producer, D6 catch-up AIR-814) is the Controller's read-only inventory immediately before a GO, with the explicit per-path evidence and unknown-STOP rules in the [runbook](../../runbooks/receipt-effect-measurement-apply.md); it was not read.
- The production identity and bookmark path of the operator is the one proven for the 0063 operator (same shared adapter); this test drives the operator through an injected binding.
- `rows_written` of the flip is unavailable from the shared adapter; it is a measurement, not a threshold.
- Test limitation: the full `npm run test:all` of the first head passed the core suite (817 of 817), but its nightly part stopped on two parallel-load timeouts of `canonical-producer-driver-mutation*.mjs` (300 s cap). Those two files passed when run alone (about 88 s); that is **not** a full `test:all` pass and is not claimed as one. The final head's evidence is recorded in the PR.
- Rollback floor: gate off first, then code only to 0072-compatible versions (#1364 or later). A production rollback is a separate owner GO.

## GO envelope still required

The owner decision for `off → require` names the operation, the schema version and exact pins read live, the pinned serving deployment, the unique operator token and the merged operator commit; see the runbook. Merging this preparation authorizes nothing.
