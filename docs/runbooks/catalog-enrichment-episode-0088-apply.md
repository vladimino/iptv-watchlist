# Catalog Enrichment episode schema, migration 0088: applied 20 Dec 2026 (AIR-738)

**Status:** the Product Owner assigned 0088 on 20 Dec 2026 after a complete version 87. The package was delivered (#1793) and **applied to production D1 `iptv` on 20 Dec 2026 at 20:58:34 UTC** under the owner apply GO; see the [apply evidence](../evidence/d1-migration/air-738-0088-apply-2026-12-20.md). The Controller independently accepted it ([record](https://trello.com/c/Dcbdlf40#comment-6b28421dc1ee307d684e0318)). The apply authorizes no AIR-739 admission, no episode row, no producer, no retry and no flag, Task, Access, R2 or Cloudflare setting change, and no repeat apply is authorized. A merge and a deploy apply nothing. This page authorizes no further production write. **AIR-739 (live episode admission) is not this package.** **Update 21 Dec 2026:** AIR-739 later admitted the first open episode row (20 Dec 23:04 Madrid) and the owner accepted hourly progress as currently deployed (21 Dec 14:37 Madrid). This page still authorizes no further apply. The rest of this page is the plan the 0088 apply followed.

Executor: the responsible stream's Executor, after a separate owner apply GO that names this envelope. Controller: independently verifies the live predecessor and the apply readback. Work item: [AIR-738](https://trello.com/c/Dcbdlf40). Predecessor: migration 0087, applied to production D1 and independently Controller-accepted on 20 Dec 2026 ~20:29 Madrid.

## What the package is

[`0088_catalog_enrichment_episode.sql`](../../migrations/0088_catalog_enrichment_episode.sql) is the numbered admission of [`staged/catalog-enrichment-episode.sql`](../../migrations/staged/catalog-enrichment-episode.sql) (comments removed, byte for byte) ([ADR 0247](../adr/0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md) Accepted). It follows a complete version 87 and refuses anything else before an object is created.

It adds, in one atomic batch:

1. nullable `projection_run.attempt_gen`
2. nullable `catalog_enrichment_tick.attempt_gen` and unique partial index `catalog_enrichment_tick_gen`
3. nullable `catalog_enrichment_tick.covered` (1 or NULL)
4. `catalog_enrichment_tick_pending_due` dropped and recreated under the same name with `AND covered IS NULL`
5. empty STRICT table `catalog_enrichment_episode`, indexes `catalog_enrichment_episode_open` and `catalog_enrichment_episode_owed`, triggers `catalog_enrichment_episode_sealed` and `catalog_enrichment_episode_keep`
6. the `schema_contract` bump 87 → 88

It writes **no row** and no gate row. The first open episode row is AIR-739. Replaces the physical shape of held `on-hold/0061` (history only).

## Pins

| Item | Value |
| --- | --- |
| File | `migrations/0088_catalog_enrichment_episode.sql` |
| SHA-256 | `e2247128c6d4550cd40dde6756d8acf4b6ed1d98e980e710eb06c9b4b2916222` |
| git blob | `9447aabace96371b866b61c8b7219849c104c34f` |
| Window | `--window v87`, reference `scripts/d1-migration-window-v87-reference.json` (`buildV87Reference()` from the real chain 0001..0088 on scratch SQLite) |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |
| Risk | Compatible additive: nullable columns, an empty table, a bounded rebuild of `catalog_enrichment_tick_pending_due` (live tick count is a status fact; about 12,655 ticks at the 20 Dec 2026 L0 of AIR-800). No quiet window. Concurrent Catalog Enrichment ticks must not fail landing. |

The operator SHA-256 and the v87 manifest digest change with any operator or reference edit. Derive them at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('manifest',o.v87ManifestSha256(),'operator',o.operatorSha256(),'reference',o.v87ReferenceSha256()))"
```

## Compatibility

| Serving code | Schema 87 | Schema 88 |
| --- | --- | --- |
| Current Catalog Enrichment writer (column probe) | legacy lease / `absent` episode functions | `attempt_gen` advanced; episode functions ready; no Event until an open row exists |
| AIR-927 (no per-tick publication) | unchanged | unchanged |

Applying 0088 does not insert an episode row and does not change Events publication. Code rollback does not drop the objects.

## Command (after owner GO)

`--status` writes nothing. `--apply` is not authorized until the owner GO names the checkout, the two digests, and `--through 88 --start 87`.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v87 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v87 --apply --through 88 --start 87 --confirm apply --manifest-sha256 <v87 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. A partial predecessor (episode objects or `attempt_gen`/`covered` already present) is `partial_schema` and writes nothing.

## Readback plan

1. **Before (live, same session as the apply):** schema version 87, one contract row, verified v87 chain, episode objects absent, `attempt_gen` and `covered` absent, `catalog_enrichment_tick_pending_due` present without `covered`, `catalog_enrichment_episode` absent. Tick count is recorded as a fact, not a stop. No other schema writer in progress.
2. **After:** version 88, episode objects present with the reference fingerprints, `attempt_gen` and `covered` present, pending-due index includes `AND covered IS NULL`, `catalog_enrichment_episode` row count 0. Tick rows are preserved (count may have moved with a concurrent tick).
3. A lost response, transport error or unreadable readback is never read as not landed. The operator makes no second batch. `write_uncertain` or `landed_invariant_failed` stops the stream.

`status --window v87` at version 88 reports `already_at_target` and writes nothing. Replaying the original apply command with `--start 87` after the version is already 88 refuses with `start_mismatch` before any write.

## Recovery

If the batch fails, read the version and the episode objects. Unchanged 87 with the objects absent means nothing landed. Anything else is a stop: do not retry and do not drop the objects without a new owner operation. Dropping the schema is not a code rollback. Time Travel of the whole database is a separate GO.

## Out of scope

No AIR-739 admission, no episode/gate row, no producer run, no retry of owed Events, no flag, Task, Access, R2 or Cloudflare setting change. The apply of this package does not start those. Live admission is the separate [AIR-739 runbook](catalog-enrichment-episode-admission.md). Do not re-apply 0088.

Offline proof: `tests/migration-0088-catalog-enrichment-episode.mjs`, `tests/d1-migration-window-v87.mjs`.
