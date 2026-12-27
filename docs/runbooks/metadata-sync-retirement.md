# `metadata_sync` and R2 mirror writes retirement (AIR-820, ADR 0244 D8d2)

**State:** prepared, not performed. `METADATA_SYNC_RETIRED` in `src/worker.js` ships `false`. It is a code constant, not a feature flag: the retirement is a separate change whose merge and deploy are the activation, so it needs its own owner GO.

## What the flip changes

| Path | With `true` |
| --- | --- |
| `beginSync` | No member is `pending`, so a new run starts at `epg`. Cached facts are read by member key (`loadMetadataRecords`), which never rewrites the mirror |
| `POST /api/sync/metadata` | A run left at `metadata` moves to `epg`. No Letterboxd or Wikidata request, no cache, mirror or canonical write |
| `metadataSync` / `metadataSyncStep` | Unreachable, so the 30-day refresh ends and `metadata_cache` and `metadata.json` have no writer |
| `titles.json`, `people.json` | Neither read nor written by `epgSync` in any state (at the open Film/Person marker they already are not) |

Unchanged: the Watchlist, Ratings, EPG scan and publication, Person enrichment, repair and lease fences, stored D1 rows and R2 objects, and `src/canonical-metadata-sync-producer.js` (Discovery admission and the producer registry use its localization projection helpers). Nothing is deleted; object deletion is AIR-821.

## Still reading the frozen D1 `metadata_cache`

These readers keep working on a cache nothing writes. They must move or be accepted before the cache itself is retired and before AIR-820 can claim no legacy dependence:

- `beginSync` (`mergeWatchlistFilm`, `src/worker.js`);
- `letterboxdTmdbOf` (Letterboxd Sync removal and rated-admission retention identity);
- `describeFilms` (Watchlist Event labels).

## Preconditions

1. [AIR-819](https://trello.com/c/yIs9S6AZ) is done.
2. A dated read-only check still shows the state of the [evidence record](../evidence/catalog-enrichment/air-820-metadata-sync-writers-2026-12-27.md): Watchlist marker `d1`, no `metadata_sync` receipt after 20 November, unchanged object times, no run at `metadata`.
3. The owner gives an operation-specific GO.

## Operation

1. A pull request sets the constant to `true`, updates the assertion of `tests/metadata-sync-retirement.mjs` that pins `false`, and updates the architecture diagrams, the scheduling and API references and this state line. Removing the dead code, the `/api/sync/metadata` caller and the `metadata_sync` producer registration is a later change.
2. Deploy outside a running EPG run.
3. After the next two natural EPG runs: both complete, no `metadata_sync_breakdown` log, no new `metadata_sync` receipt, unchanged times of the three objects.

## Rollback boundary

Revert the constant and deploy. No data restore is involved. The stage resumes only for a run that is not pinned to a Watchlist snapshot, which needs the Watchlist marker off `d1`. While the constant is `true`, such an unpinned run would get no Letterboxd page metadata for new members: revert the constant together with, or before, any Watchlist authority rollback.
