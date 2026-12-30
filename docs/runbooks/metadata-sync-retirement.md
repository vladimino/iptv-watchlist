# `metadata_sync` and R2 mirror writes retirement (AIR-820, ADR 0244 D8d2)

**State:** `METADATA_SYNC_RETIRED` in `src/worker.js` is `true`, under the owner GO of 29 December 2026 ([evidence](../evidence/catalog-enrichment/air-820-metadata-sync-retirement-2026-12-29.md)). It is a code constant, not a feature flag: the merge and deploy of that change are the activation. Deploy and the two-run acceptance (operation steps 2 and 3) are not recorded here yet.

## What the flip changes

| Path | With `true` (current) |
| --- | --- |
| `beginSync` | No member is `pending`, so a new run starts at `epg`. An unpinned run builds its members from canonical D1 like a pinned one and never reads the cache or rewrites the mirror |
| `POST /api/sync/metadata` | A run left at `metadata` moves to `epg`. No Letterboxd or Wikidata request, no cache, mirror or canonical write |
| `metadataSync` / `metadataSyncStep` | Unreachable, so the 30-day refresh ends and `metadata_cache` and `metadata.json` have no writer |
| `titles.json`, `people.json` | Neither read nor written by `epgSync` in any state (at the open Film/Person marker they already are not) |

Unchanged: the Watchlist, Ratings, EPG scan and publication, Person enrichment, repair and lease fences, stored D1 rows and R2 objects, and `src/canonical-metadata-sync-producer.js` (Discovery admission and the producer registry use its localization projection helpers). Nothing is deleted; object deletion is AIR-821.

## Readers of the frozen D1 `metadata_cache`

No ordinary run reads it. A run pinned to a Watchlist snapshot (every run at the `d1` Watchlist marker) takes identity, titles, facts, credits and search titles from canonical D1 (`epgMemberRecords`); `letterboxdTmdbOf` and `describeWatchlistChanges` read canonical D1 too. The poster fallback of `catalogAvailable` works on the canonical metadata records of the request; its `metadata_cache` source label is historical.

What still reads it, only if the constant is reverted to `false`, and only for an unpinned run (Watchlist marker off `d1`, a rollback): `beginSync` (`mergeWatchlistFilm`) and `metadataSyncStep`. Both are the stage's own working set and are unreachable with the constant at `true`. `useAuthoritativeMetadata` in `src/metadata-cache.js` has no caller.

**Accepted loss (census of 27 December 2026):** no facts, credits, original title or Russian title existed only in the cache for current members. 22 cache aliases (21 films) that had matched a programme showing were copied to `film_alias` (kind `title`) that day with owner approval. The other cache-only aliases are deliberately dropped and are no longer EPG search keys; a same-day `SELECT` count, by exact string against `film_alias`, localization sources and the original title, gave about 12,000 alias strings across 363 current members.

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
