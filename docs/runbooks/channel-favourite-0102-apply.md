# Favourite channels table, migration 0102: apply plan (AIR-1096)

**Status: applied 24 Dec 2026 16:00 UTC; do not re-apply** ([evidence](../evidence/d1-migration/air-1099-0102-apply-2026-12-24.md)). The apply needed its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete version 101 ([0101](letterboxd-archive-import-0101-apply.md)).
- File [`migrations/0102_channel_favourite.sql`](../../migrations/0102_channel_favourite.sql): SHA-256 `4c29bf67c68e1c61a4cbd11bc1ea83c291305db75add12bbfad8cdfa7811e375`, git blob `efb06d269df2ae1be1f063264578795e8134c44e`.
- Accountable Controller and execution actor: the AIR-1096 stream Controller (the Claude Code session that delivers the card) runs the apply after the owner GO; the owner accepts it.
- Operator: the existing window operator, `--window v101`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v101 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v101 --apply --through 102 --start 101 --confirm apply --manifest-sha256 <v101 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: one new empty STRICT table. No existing object changes and no table row other than `schema_contract` is written. Only [`/api/channel-favourites`](../reference/api/channel-favourites.md) reads or writes the table: before the apply it answers `503`, after it the route works; no other path changes. No backfill, no pipeline pause and no quiet window.

## Readback

1. **Before:** `--status` shows version 101, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 102, verified chain, `objects` 1.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports (`bookmarkBefore`), the batch `rows_written` where reported, and the start and end times.

## Stop and recovery

Stop on a live version other than 101, an unverified chain, the table name present, a digest mismatch or an ambiguous readback. The new table is unused, so a landed apply needs no recovery action; a code rollback does not drop it and the version does not go back. A defect in the schema is fixed by a later numbered migration.

Offline proof: `tests/migration-0102-channel-favourite.mjs`, `tests/d1-migration-window-v101.mjs`.
