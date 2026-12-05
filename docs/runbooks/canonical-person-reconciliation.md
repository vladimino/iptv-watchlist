# Canonical Person historical reconciliation (O2): baseline, causal delta, validation and rollback contract

**Status:** offline proof delivered by [AIR-754](https://trello.com/c/iDNPq83Z) (card S3 of [ADR 0236](../adr/0236-canonical-person-lifecycle-and-person-enrichment.md), Accepted, as amended by [ADR 0242](../adr/0242-native-person-key-is-role-neutral-identity.md)). **This runbook is not a GO.** The operation itself (O2, [AIR-762](https://trello.com/c/86deliDI)) needs `0058` applied (O1), the S4 writers keeping the shadow current, and its own owner-approved L3 plan. Nothing here writes anything; the plan module is offline and no Worker, route or Task imports it. Evidence: [AIR-754 offline proof](../evidence/film-person/air-754-canonical-person-reconciliation-offline-proof-2026-12-05.md).

## The unit of work

One **unit** is one writer command: a `merge` of the Persons that hold one resolved human's records (`mergePersons`), or a `split` of a Person that holds several humans (`splitPerson`, native-closed parts). A **pass** is at most `batchUnits` units (default 20), a number of commands, never a number of humans or records of the model. The identity decision is only ever the single resolver; the plan never decides identity.

## Procedure (for the later operation; every step reads live state, none is remembered)

1. **Watermark.** Read the `canonical_revision` watermark and the person authority marker (mode `legacy`, generation). Read the records, key rows, name aliases, credits, verified Films and owner decisions **as of that watermark** into the plan input. Compute `planReconciliation(input, {membership, watermark})`; the plan carries a `snapshot` digest of exactly what it stands on.
2. **Preflight.** Run the plan on the read-only snapshot **before** any write and report `totals`: `continuationRequired` and `pendingOwnerSame` must be understood, not silently accepted. A unit with `continuation_required` has no executable path yet (below); its presence is a stop condition for declaring O2 complete, not a reason to skip it. Record the lossless counts (`RECONCILIATION_COUNT_SQL`).
3. **Passes.** Stage order: `split` units, then `merge` units (a merge over a Person that still spans two humans is `blocked_by_split`). For each unit of `nextBatch(plan, cursor)` read the live `canonical_revision` of every listed Person and call the writer with `mergeInput` / `splitInputs`. Keep the cursor (`unitOrder` of the last finished unit) in the operation's own run record. A writer refusal is data: `film_person_precondition` or `film_person_revision_conflict` means the evidence moved, so recompute the plan; it is never retried blindly or forced.
4. **Interruption and replay.** Stop at any unit. Recompute the plan from the live membership: finished units leave it, the same call resumes. Re-sending a finished unit returns the writer's `already: true` no-op. A pass is idempotent.
5. **Causal delta.** Rows committed after the watermark are the delta. `planDelta(baseline, input, changedRecordIds)` recomputes only their closure and lists `retired` unit ids; run passes until the recomputed plan is empty. A stale read-only "zero duplicates" query is never the proof.
6. **Validation at the final watermark.** Re-read the live state and run `validateReconciliation(input, membership, {facts: {before, after}})` plus every query of `RECONCILIATION_VALIDATION_SQL` (each must return 0) and `RECONCILIATION_COUNT_SQL` (equal to step 2). `ok` and `complete` must both be true. Validation re-runs against the live state; it is not copied from the plan.
7. **Readback.** Report the exact unit counts, ledger rows (`person_merge` and `person_merge_member`), the validation checks and the counts.

## What may be accepted as complete

`complete` is true only when nothing is `ready`, `pending_owner_same`, `blocked_by_split` or `continuation_required`. Computed candidates (namesakes, conflicting native ids, ambiguous co-credit, a refused bridge) are legitimate findings and do not block it. An owner `same` stays pending until the authenticated owner writer (card S5) exists; an owner `different` already acts as a constraint on bridge unions and is never reported as applied by this procedure.

## Rollback

Merge and split change membership only, never data, so the data is intact at every point. The append-only ledger is the rollback record: a merge is undone by a `splitPerson` that `reverts` its `mergeId` (native-closed), and the plan itself names a Person that spans two humans as a `split` unit. Reverting the code does not revert D1; each undo is its own approved operation. No authority mode changes in O2.

## Bounds and the one open design point

Caps of one command (Persons 8, moving records 96, key rows 88, split groups 6, `co_credit` credit rows 400) classify a unit; they never shrink a human. A human has at most four native records (one TMDB and one Letterboxd value, actor and director), so a unit above a cap is a data-driven exception: more than 88 key rows, a `co_credit`-only join over more than 400 credit rows, or more than eight Persons through keyless records. Such a unit is `continuation_required` and cannot be executed with the writers as delivered, because every step of a chain must be provable against the full holder set and one bounded batch cannot assert it. This needs a decision on a new writer contract before O2 can complete; it is not solved by raising a cap or by compacting evidence. Whether any such human exists in production is answered by step 2 on the read-only snapshot, not by a separate census.
