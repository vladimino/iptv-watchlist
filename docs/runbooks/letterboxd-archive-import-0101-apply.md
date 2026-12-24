# Letterboxd archive import tables, migration 0101: apply plan (AIR-1077)

**Status: applied 24 Dec 2026 13:51 UTC ([evidence](../evidence/d1-migration/air-1077-0101-apply-2026-12-24.md)); do not re-apply.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 100 ([0100](catalog-enrichment-occupancy-index-0100-apply.md)).
- File [`migrations/0101_letterboxd_archive_import.sql`](../../migrations/0101_letterboxd_archive_import.sql): SHA-256 `4aef4b2b173e81a7a760653279fba58f40e6e3dfea73b4e0820146964063ce5d`, git blob `f485532c89b5b58e4219208ab0a28b487a3990eb`.
- Accountable Controller and execution actor: the AIR-1077 stream Controller (the Claude Code session that delivers the card) runs the apply after the owner GO; the owner accepts it.
- Operator: the existing window operator, `--window v100`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v100 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v100 --apply --through 101 --start 100 --confirm apply --manifest-sha256 <v100 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: five new STRICT tables, two indexes and one seed row in `letterboxd_import_watermark`. No existing object changes and, apart from the seed, no table row other than `schema_contract` is written. No runtime code reads or writes the new objects, so old and new Workers behave the same before and after. No backfill, no pipeline pause and no quiet window.

## Readback

1. **Before:** `--status` shows version 100, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 101, verified chain, `objects` 7.
3. One read-only query: `SELECT id, generated_at FROM letterboxd_import_watermark` returns `1, 2026-11-08T13:55:00.000Z`.
4. A lost response or unreadable readback is never read as not landed.
5. The outcome record keeps the pre-apply Time Travel bookmark the operator reports (`bookmarkBefore`), the batch `rows_written` where reported, and the start and end times.

## Stop and recovery

Stop on a live version other than 100, an unverified chain, any of the seven names present, a digest mismatch or an ambiguous readback. The new objects are unused, so a landed apply needs no recovery action; a code rollback does not drop them and the version does not go back. A defect in the schema is fixed by a later numbered migration.

Offline proof: `tests/migration-0101-letterboxd-archive-import.mjs`, `tests/d1-migration-window-v100.mjs`.
