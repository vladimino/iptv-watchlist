# Discovery archive head columns, migration 0097: apply plan (AIR-1057)

**Status: applied 24 Dec 2026 08:09 UTC ([evidence](../evidence/d1-migration/air-1058-0097-apply-2026-12-24.md)); do not re-apply.** The apply was made under its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 96. [0096](film-personal-updated-0096-apply.md) was applied before it.
- File [`migrations/0097_discovery_archive_head.sql`](../../migrations/0097_discovery_archive_head.sql): SHA-256 `22a11ffc0ac2a015036d6dbc06dca484bd836a363e8964816c8041b490446204`, git blob `8f45e2740a839ccf31cd543afc4ba7efd242d11e`.
- Operator: the existing window operator, `--window v96`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v96 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v96 --apply --through 97 --start 96 --confirm apply --manifest-sha256 <v96 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: four columns on the one `discovery_authority` row with constant defaults. No backfill and no quiet window. No runtime code reads or writes the columns, so old and new Workers behave the same and `current.json` stays the archive pointer. The apply is not the [cutover](../reference/data/discovery-archive-head.md).

## Readback

1. **Before:** `--status` shows version 96, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 97, verified chain, `objects` 4, `rows` 0 (no row off `r2`).
3. A lost response or unreadable readback is never read as not landed.

## Stop and recovery

Stop on a live version other than 96, an unverified chain, any of the columns present, a digest mismatch or an ambiguous readback. A code rollback does not drop a column; the version does not go back.

Offline proof: `tests/migration-0097-discovery-archive-head.mjs`, `tests/d1-migration-window-v96.mjs`.
