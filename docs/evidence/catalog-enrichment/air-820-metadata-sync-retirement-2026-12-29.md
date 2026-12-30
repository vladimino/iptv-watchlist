# AIR-820: `metadata_sync` retirement flip

**Date:** 2026-12-29 (UTC, about 23:08). **Card:** [AIR-820](https://trello.com/c/TYmbu7i0). **Runbook:** [retirement](../../runbooks/metadata-sync-retirement.md).

**Owner GO:** 29 December 2026, operation-specific: set `METADATA_SYNC_RETIRED` to `true`. It does not cover deletion of R2 objects (AIR-821).

## Preconditions (L0: D1 `SELECT`, R2 object listing)

| Precondition | Reading |
| --- | --- |
| AIR-819 done | Card in the done list |
| Watchlist marker | `d1`, generation 3, writes `open` |
| `metadata_sync` receipts | 29, all `applied`; 2026-11-17T16:02:01Z to 2026-11-20T16:01:48Z, none later |
| `metadata_cache` | marker `d1`, `cache_generation` = `mirror_generation` = 45; 439 rows; newest `metadata_at` 2026-11-20T16:00:52Z |
| `metadata.json` | 1,447,490 bytes, 2026-11-20T16:01:50Z (unchanged) |
| `titles.json` | 3,148 bytes, 2026-11-15T16:01:12Z (unchanged) |
| `people.json` | 406,659 bytes, 2026-11-15T16:01:18Z (unchanged) |
| Run at `metadata` | None: the D1 checkpoint (`d1`, generation 2, `open`) holds run key 2026-12-29 at `complete`, 16:19:42Z, no error |

The R2 `sync.json` object (last modified 2026-11-21) predates the D1 checkpoint and is not the run state.

## Change and limits

The constant is `true` in code. Merge and deploy are the activation; neither is recorded here. Still open: deploy outside a running EPG run, then two natural EPG runs that complete with no `metadata_sync_breakdown` log, no new `metadata_sync` receipt and unchanged times of the three objects. Worker logs were not read for this note. Rollback: revert the constant and deploy.
