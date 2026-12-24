# Film anticipation, migration 0095: apply plan (AIR-1047)

**Status: applied 23 Dec 2026 20:28 UTC, schema 95. Do not re-apply.** The apply ran once under its own owner GO, as the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068) requires ([evidence](../evidence/d1-migration/air-1048-0095-apply-2026-12-23.md)). The plan below is historical.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 94.
- File [`migrations/0095_film_anticipation.sql`](../../migrations/0095_film_anticipation.sql): SHA-256 `ec19bec3b04375850609a780d61389ee53b7d006957681b6d5ca439969b27e51`, git blob `572d1a0e30e002b8cfabad8b52e6379ce8772e7a`.
- Operator: the existing window operator, `--window v94`. `--status` prints the manifest and operator digests the GO names:

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v94 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v94 --apply --through 95 --start 94 --confirm apply --manifest-sha256 <v94 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: one new empty STRICT table with its automatic index; no existing object or row is touched and no backfill runs, so no quiet window is needed. Old Workers never read the table. New Workers before the apply answer `503` from [`/api/anticipated`](../reference/api/anticipated.md) and leave the manual mark and merges as before. After the apply the table is empty until the owner writes; no UI writes it in this delivery.

## Readback

1. **Before:** `--status` shows version 94, one contract row, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 95, verified chain, `objects` 1, `rows` 0.
3. A lost response or unreadable readback is never read as not landed. The operator makes no second batch.

## Stop and recovery

Stop on a live version other than 94, an unverified chain, the table present, a digest mismatch or an ambiguous readback. A code rollback does not drop the table; the version does not go back.

Offline proof: `tests/migration-0095-film-anticipation.mjs`, `tests/d1-migration-window-v94.mjs`, `tests/film-anticipation.mjs`.
