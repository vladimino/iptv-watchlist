# `film.personal_updated_at`, migration 0096: apply and backfill plan (AIR-1035)

**Status: the migration was applied on 23 December 2026 at 23:48 UTC (production schema 96). The backfill is pending.** The apply and the backfill are two separate production operations, each with its own owner GO, under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy runs neither.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 95.
- File [`migrations/0096_film_recent_changes.sql`](../../migrations/0096_film_recent_changes.sql): SHA-256 `5d494330296a897061184ab299cb873ee9cdc2e0cf17834dc28d3f707f24ee36`, git blob `c1aba322b0a8d3f103e81434e4077417ee72d88c`.
- Operator: the existing window operator, `--window v95`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v95 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v95 --apply --through 96 --start 95 --confirm apply --manifest-sha256 <v95 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: one nullable column and one partial index, empty at creation; no row is written and no quiet window is needed. Old Workers never read the column. New Workers before the apply write nothing extra and answer `sort=recent` with the alphabetical order. After the apply writers start to set the column without a redeploy.

## Readback

1. **Before:** `--status` shows version 95, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 96, verified chain, `objects` 2.
3. A lost response or unreadable readback is never read as not landed.

## Backfill (separate GO, after the accepted apply)

[`scripts/air-1035-recent-backfill.mjs`](../../scripts/air-1035-recent-backfill.mjs) fills the value from the actions of the last 30 days: Watchlist changes, personal facts (not `letterboxd_export` or `letterboxd_films_list`), «Начал просмотр» and «Особо жду». It never lowers a stored value, so it can be repeated.

```sh
node scripts/air-1035-recent-backfill.mjs                                   # dry run: counts per source, films, wouldChange
node scripts/air-1035-recent-backfill.mjs --since <since of the dry run> --apply --confirm apply
```

Review the dry run first: a source with an implausibly large count is a bulk load inside the window, which is a reason to stop. Expected readback: `remaining` 0.

## Stop and recovery

Stop on a live version other than 95, an unverified chain, the column present, a digest mismatch or an ambiguous readback. A code rollback does not drop the column. A wrong backfill is display order only.

Offline proof: `tests/migration-0096-film-personal-updated-at.mjs`, `tests/d1-migration-window-v95.mjs`, `tests/air-1035-recent-sort.mjs`.
