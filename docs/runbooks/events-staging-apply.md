# Events staging: apply preparation and isolated measurement envelope (AIR-720, prepared, not executed)

Prepared for the owner-assigned admission number **0074** ([ADR 0240](../adr/0240-events-are-d1-owned-relational-facts.md) decision 7). **Nothing here is authorized**: no live apply, no measurement against production, no activation. The staged carrier [`migrations/staged/event-generation-staging.sql`](../../migrations/staged/event-generation-staging.sql) stays outside the numbered chain until this package, the then-actual predecessor and the owner's apply approval are all in hand. Whether the predecessor is really version 73 is read live (schema_contract, migration registry apply history) immediately before numbering; the registry alone is not proof.

## Compatibility (code delivered before the apply is inert)

- Without the schema, `stagingSchemaInstalled` is false and an oversize Event is refused whole (`event_inline_bound_exceeded`): behaviour of every deployed binary is unchanged. The new binary needs no schema to run.
- With the schema applied and an OLD binary deployed: the re-created guards keep every 0059 rule for the inline path (parent first, children under the existing parent, replay ignored, conflict aborts, sealed rejects). The only added cases are an OPEN `event_stage` set (which an old binary never creates) and the controlled delete of a CLAIMED, unpublished generation. An old binary therefore behaves identically.
- The numbered file must keep the five guard names (`event_record_insert_guard`, `event_ref_insert_guard`, `event_source_insert_guard`, `event_ref_no_delete`, `event_source_no_delete`) so the 0059 schema probe (`eventRecordSchemaVerdict`) still reports `active`; the new objects are outside its reserved list.

## Apply (owner-gated, by the existing migration-window operator)

1. Preflight reads: `schema_contract.version` equals the expected predecessor, no `event_stage*` object exists, Events marker readable, no staged object of this carrier already present (the first statement of the file refuses otherwise).
2. The numbered file is the carrier byte for byte plus a predecessor guard and the `schema_contract` version bump to the assigned number. Whether the provider applies a migration file as ONE atomic unit (so the DROP/CREATE trigger pairs have no window without a guard) is **not assumed**: it is read from the isolated measurement below; if it is not atomic the apply runs with Events admission held (the Events hold of the C2 runbook, or a maintenance window with writers quiet).
3. Readbacks after apply: version, the 8 staging objects (`STAGING_OBJECTS`), the 5 re-created guards contain `event_stage`, `eventRecordSchemaVerdict` still `active`, `stagingSchemaInstalled` true, zero `event_stage` rows.
4. Recovery: the file only adds objects and replaces five triggers; a failed apply is a forward fix. A replaced trigger can be restored from 0059 verbatim (kept in the registry) if the apply stopped between a DROP and its CREATE.

## Isolated provider measurement envelope (scratch D1, never production)

On a scratch D1 database created for the purpose, with 0059 and the carrier applied, measure the COMPOSED paths, not synthetic refs alone:

| Case | What is built | Record |
| --- | --- | --- |
| Wide EPG Watchlist diff | the real `watchlistEvent` builder output for 1001, 5000 and 20000 added films with real title lengths, composed through `stageEvent` + `planStagedFinalization` with the checkpoint-style witness | statements and bound parameters per batch, bytes per statement, rows written (index writes included), wall time per batch and in total, requests, the largest accepted batch size |
| Wide Watchlist fill-once mutation | `existingPlan` mutation for one removed film of a 20000-ref Event | statements, rows, wall time |
| Visible replay | the counter-based replay batch of a 20000-ref Event | statements, wall time (must not grow with children) |
| Oversized Prediction details | the ~93 KB admissible details payload; the stored representation decision belongs to the shared package (details are one parent statement today) | accepted or refused by the provider, statement envelope |
| Failure and resume | a batch that fails on a later row, a lost reply after finalization, a resume with `stageBudget` | rollback behaviour, durable counter, retry cost |
| Reaper | a claimed 20000-ref abandoned set | bounded calls and wall time per call |
| Apply atomicity | the carrier file applied with a concurrent writer | whether guards are ever absent |

`STAGE_BATCH_STATEMENTS` (provisional 50 statements, 350 references) is confirmed or changed from this record. The record is dated evidence under `docs/evidence/`; no measurement has been executed.

## Operational recovery (exact maintenance procedure, no new scheduler)

`reapAbandonedStage(env,{olderThan})` is a named recovery writer run on owner request, not on a schedule. It claims the set that made no durable progress since `olderThan` (`touched_at`, moved by every real child insert, so a live slow attempt is never claimed) or a generation whose id was finalized with another gen; a claim fences a late chunk and a late finalization; it deletes in bounded ranges of at most `REAP_RANGE` rows per call and continues a CLAIMED set first; after the set row is gone a fresh attempt reopens the same generation. Each call is a bounded unit; the procedure repeats until `done`.
