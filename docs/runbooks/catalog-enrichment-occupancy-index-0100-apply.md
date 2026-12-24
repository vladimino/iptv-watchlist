# Enrichment occupancy stream index, migration 0100: apply plan (AIR-946)

**Status: applied 24 Dec 2026 13:00 UTC ([evidence](../evidence/d1-migration/air-946-0100-apply-2026-12-24.md)); do not re-apply.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 99 ([0099](notification-center-0099-apply.md)).
- File [`migrations/0100_catalog_enrichment_state_occupancy.sql`](../../migrations/0100_catalog_enrichment_state_occupancy.sql): SHA-256 `3f47db0f21acfadfe806724c894d31ec3d66dfd96d01c2812e9b70cdff9102ee`, git blob `160f479b01e7d1fba2fed17f63c3fb67bc7d9e14`.
- Accountable Controller and execution actor: the AIR-946 stream Controller (the Claude Code session that delivers the card) runs the apply after the owner GO; the owner accepts it.
- Operator: the existing window operator, `--window v99`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v99 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v99 --apply --through 100 --start 99 --confirm apply --manifest-sha256 <v99 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive with a bounded index build over a populated table. No table row other than `schema_contract` changes, and old and new Workers run the same SQL before and after.

- **Size.** `catalog_enrichment_state` held 89,961 rows when AIR-946 measured it, with 0 rows matching the index predicate; read the present count before the GO.
- **Build.** One pass over the table and one index entry per matching row. The batch holds the database writer while it builds, so concurrent writes wait or fail and follow their ordinary retry. The duration on D1 is not measured. No pipeline is paused and no quiet window is required.
- **Standing cost.** One index entry is written when a row enters or leaves the predicate, is deleted while in it, or has an indexed column updated.
- **Effect.** The occupancy pick of [`src/catalog-enrichment-drain.js`](../../src/catalog-enrichment-drain.js) (and the occupancy arm of the Monitor count) reads the index instead of the table (AIR-946 measured about 217 million rows read in half a day). The reduction in production is accepted only from the live metrics after the apply.
- **Predicate coupling.** The planner uses the index only while the query carries the terms of the index `WHERE`; a change of `OCCUPANCY_PART_WHERE` needs a new migration. `tests/migration-0100-catalog-enrichment-occupancy-index.mjs` checks the match.

## Readback

1. **Before:** `--status` shows version 99, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 100, verified chain, `objects` 1.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports (`bookmarkBefore`), the batch `rows_written` where reported, and the start and end times.

## Stop and recovery

Stop on a live version other than 99, an unverified chain, the index present, a digest mismatch or an ambiguous readback. A code rollback does not drop the index; the version does not go back.

Offline proof: `tests/migration-0100-catalog-enrichment-occupancy-index.mjs`, `tests/d1-migration-window-v99.mjs`.
