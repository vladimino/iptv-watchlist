# Predictions serving marker, migration 0109: apply plan (AIR-891, ADR 0245 P11a)

**Status: applied 25 Dec 2026 17:18:36 UTC ([evidence](../evidence/d1-migration/air-891-0109-apply-2026-12-25.md)); do not re-apply. Accepted by an independent readback on 26 Dec 2026 ([evidence](../evidence/d1-migration/schema-0108-0110-acceptance-2026-12-26.md)).** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply. This plan does not cover the flip to `film_id`, which is a separate owner operation.

## Scope and pins

- Target: production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`). Predecessor: a complete, accepted version 108 ([0108](person-name-check-0108-apply.md), AIR-1116). 0108 belongs to its own stream and has its own GO.
- File [`migrations/0109_prediction_serving_marker.sql`](../../migrations/0109_prediction_serving_marker.sql): SHA-256 `80a0bed345e4c5f6a172234a93d51337063d5e107a91e958245c766818ba0fe5`, git blob `58193986750a8151cc30eeef3f539d457c70a965`.
- Accountable Controller: the lead session of the Predictions (AIR-891) stream. It asks the owner for the apply GO, hands the apply to the Executor, reads the result back independently and records acceptance.
- Execution actor: an Executor session named by that Controller, not the Controller itself. It runs the operator once.
- Operator: the existing window operator, `--window v108`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v108 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v108 --apply --through 109 --start 108 --confirm apply --manifest-sha256 <v108 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Risk class: **compatible additive**. One new STRICT table with one row (`legacy`, generation 0, no new commit) and 26 triggers, several of them on existing legacy and `film_prediction_*` tables. While the row says `legacy` every one of those is silent, so no writer behaviour changes. Cost does not depend on data size. No pipeline pause, no quiet window, no flag change.

The deployed wiring reads an absent `prediction_serving` table as the legacy route, and an installed `legacy` row as the same route, so code and schema can be in either order.

## Acceptance

1. **Before:** `--status` shows version 108, a verified chain, `facts.family.objects` 0, `filesPinned` true, decision `apply`.
2. **After:** version 109, verified chain, `objects` 27, `marker` `{rows: 1, legacyRows: 1, generation: 0, newCommits: 0}`, decision `already_at_target`.
3. **Independent readback** by the Controller: `schema_contract` version 109 and the one `prediction_serving` row.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports, the batch `rows_written` where reported, and the start and end times. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 108, an unverified chain, an existing `prediction_serving%` object, a digest mismatch or an ambiguous readback. The SQL guard aborts the whole batch on a wrong version or predecessor shape. A lost response or unreadable readback is never read as not landed: read the state, do not retry. The version never goes back. A code rollback leaves the inert marker in place, which is harmless; removing it would need a new numbered migration.

Offline proof: `tests/migration-0109-prediction-serving-marker.mjs`, `tests/d1-migration-window-v108.mjs`.
