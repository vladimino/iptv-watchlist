# Pending enrichment signal index, migration 0107: apply plan (AIR-946)

**Status: applied 25 Dec 2026 08:58 UTC ([evidence](../evidence/d1-migration/air-946-0107-apply-2026-12-25.md)); do not re-apply.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 106 ([0106](airing-history-0106-apply.md)).
- File [`migrations/0107_enrichment_signal_pending.sql`](../../migrations/0107_enrichment_signal_pending.sql): SHA-256 `1be337b537b7bc439899b5a7289bd1c11af6e9439f088ee3d704260d73be70da`, git blob `3513e5635dd8a2b6f51cbc48e18b0303595b63e5`.
- Accountable Controller: the AIR-946 stream Controller; the owner gives the GO and accepts the outcome.
- Operator: the existing window operator, `--window v106`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v106 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v106 --apply --through 107 --start 106 --confirm apply --manifest-sha256 <v106 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: one partial index; no table row other than `schema_contract` is written. The index build reads `enrichment_signal` once and holds only the pending rows. No pipeline pause and no quiet window. The deployed code names other indexes in its signal reads, so the apply alone changes no read.

## Readback

1. **Before:** `--status` shows version 106, a verified chain, `facts.family.objects` 0, `filesPinned` true, decision `apply`.
2. **After:** version 107, verified chain, `objects` 1, decision `already_at_target`.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports, the batch `rows_written` where reported, and the start and end times. Then update the [migration index](../../migrations/README.md) and add dated evidence.
5. **Follow-up:** a separate code change names `enrichment_signal_pending` in the signal reads and measures rows read before and after. It must not deploy before this apply.

## Stop and recovery

Stop on a live version other than 106, an unverified chain, an existing object of the name, a digest mismatch or an ambiguous readback. The SQL guard aborts the whole batch on a wrong version or predecessor shape. The version never goes back.

Offline proof: `tests/migration-0107-enrichment-signal-pending.mjs`, `tests/d1-migration-window-v106.mjs`.
