# AIR-819: the ordinary readers of the R2 catalogue mirrors (ADR 0244 node D8d1)

**Date:** 2026-12-22 (UTC). **Card:** [AIR-819](https://trello.com/c/yIs9S6AZ). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted; decisions 6 and 7, node D8d1). Its earlier slices are AIR-499, AIR-516, AIR-721, [AIR-937](../architecture/air-937-s9a-surface-cutover-2026-12-13.md) and [AIR-939](../architecture/air-939-ratings-bridge-titles-2026-12-13.md).
**Code state:** the change of this record, rebased on 2026-12-23 onto `main` `046e281e`; line numbers are of that tree.
**Kind:** offline only. Source reading and local tests. No production read or write, no migration, flag, Scheduled Task or deletion. What production holds in the three objects was not looked at.

## Verdict

- In the deployed Worker no ordinary reader read `metadata.json`, `titles.json` or `people.json` before this change: every one was behind the Film/Person marker, which serves D1 at `open` and refuses every other installed state. What was left was the second arm of each reader, reachable only under the explicit local stand-in (`FILM_PERSON_DB_OPTIONAL=standin`, never deployed), and source labels that still named the R2 objects.
- Those arms are removed. The three objects have **no ordinary runtime reader in any state**. The stand-in has no canonical facts and says so; it never shows a leftover mirror.
- Canonical D1 lacks no fact that a reader showed in production. No migration is needed.
- The Letterboxd Sync ports `letterboxdTmdbOf` and `describeFilms` loaded the whole metadata **cache** (D1, not the R2 object). They now read only the records of the Films they name. Moving them off the cache is left before AIR-820 stops it. See [Remaining work](#remaining-work).

## Inventory

Classes: **reader** (ordinary runtime reader), **writer** (a writer's own read-modify-write, AIR-820), **export**, **offline** (script over a snapshot or fixtures), **text** (names the key, reads nothing).

| Site | Object | Class | Disposition |
| --- | --- | --- | --- |
| `localizedTitleStore`, `src/worker.js` (`GET /api/programme`, `GET /api/watchlist`) | titles | reader | D1 title since AIR-937. **Function removed here** |
| `catalogMetadataRead`, `findsCatalogMetadata`, `src/worker.js` (Finds, Watchlist composition) | metadata | reader | D1 since AIR-499. **R2 arm removed here** |
| `ratingsFilmLabels`, `src/ratings-film-labels.js` | metadata, titles | reader | Already moved (AIR-939). No work |
| `POST /api/started` | metadata | reader | Already moved (AIR-516). No work |
| `GET /api/events` titles | metadata, titles | reader | Already moved (AIR-721). No work |
| `adminLoadSnapshot`, `src/admin/read.js` (quality queues, search, film detail, title and name review) | titles, people | reader | D1 since AIR-499. **R2 arm and the mirror clock comparison removed here** |
| `src/admin/limbo.js` | titles, people | reader | Same snapshot. **The source list names `film_dimension` and `person_dimension`** |
| `src/admin/health.js` | none | not a reader | Since AIR-1028 a live D1 read. No change here |
| `lbaCompare`, `src/admin/letterboxd-archive.js` (archive preview) | metadata | reader | D1 since AIR-499. **R2 arm removed; the source is `film_metadata` and its version is the D1 generation** |
| Footer status, `src/enrichment.js` | metadata | reader | D1 since AIR-499. **R2 arm removed** |
| Diagnostics export `group=global`, `src/enrichment.js:5319` | metadata, titles | export | D1 since AIR-499. **R2 arm removed.** The record names `metadata.json` and `titles.json` stay: they are the export's output format |
| `metadataSyncStep`, `src/worker.js:2024-2035` | titles, people | writer | Unchanged. At `open` it reads neither (`freeze?{}`) and writes neither |
| `epgSync`, `src/worker.js:3383-3388` | titles, people | writer | Unchanged, same rule |
| `putStoredJson`, `saveCanonicalMirror`, `frozenCanonicalMirrorsLocked`, `src/worker.js` | titles, people | writer | Unchanged. The freeze of the two mirrors |
| `readMirror`, `sameMirror`, `publishMirror`, `src/metadata-cache.js` | metadata | writer | Unchanged. The one production read of `metadata.json` left: the cache writer compares the mirror before it replaces it |
| `beginSync`, `src/worker.js:1990` | metadata cache (D1) | writer | Unchanged. Part of the `metadata_sync` stage |
| `letterboxdTmdbOf`, `src/worker.js:3435`; `describeFilms`, `:3540` | metadata cache (D1) | reader of the D1 cache, not of an R2 object | Loaded the whole cache. **Now `loadMetadataRecords`: one statement over the named primary keys**, no mirror repair |
| `src/mirror-read.js` (ADR 0177 degraded page) | none of the three | not a reader | Reads the published pointer, `programme.json` and `watchlist.json`. **Owner decision needed**, below |
| `src/enrichment-projection.js:214`, `src/d1-enrichment.js` | metadata | text | A provenance label; the projector is retired (AIR-537) |
| `src/domain/film-person-reader.js`, `src/domain/film-person-backfill.js` | all three | offline | Pure modules, not bundled |
| `scripts/snapshot-store.mjs` and its importers `letterboxd-slug-inventory`, `lifecycle-diagnostics`, `lifecycle-parity`, `tmdb-tv-identity-plan` | all three | offline | Read a snapshot directory, not the Worker. Review before AIR-821 |
| `scripts/letterboxd-reconcile.mjs` and the baseline import that uses it | metadata | offline | Read a private snapshot that the owner exports from live R2. **Need a D1 source before AIR-821** |
| `scripts/metadata-cache-production.mjs` | metadata | offline | The metadata-cache operator. Retires with the cache (AIR-820) |
| `scripts/letterboxd-archive-probe.mjs`, `epg-memory-profile.mjs`, `epg-commit-memory-profile.mjs`, `local-d1.mjs`, `local-fixtures.mjs` | all three | offline | Synthetic fixtures |
| The canonical offline importer | all three | offline | Already deleted |

## What a reader answers now

| State | Answer |
| --- | --- |
| Marker `open` | Unchanged: bounded D1 SELECTs of the ids the request names |
| Marker `held`, `r2`, `prepared` or unreadable, or a generation move | Unchanged: typed `503`, no R2 read |
| A failed D1 read at `open` | Finds, Admin limbo and snapshot reads, archive preview and export: `503`. Footer: the blocks that need the metadata are `unknown` and `degraded` names `metadata`. Never an empty answer |
| The explicit local stand-in | No canonical facts: document titles, no metadata poster or Letterboxd link, `dictionary_missing` in Admin, `unavailable` metadata in the archive preview, `unknown` in the footer, `null` in the export |

Visible differences in production are two source labels: Admin limbo lists the D1 tables among their reads, and the archive preview names its metadata source `film_metadata` («метаданные фильмов»). `titlesUpdatedAt` and `peopleUpdatedAt` stay in the Admin snapshot and are `null`, as they already were at `open`.

## Proof

| Claim | Test |
| --- | --- |
| The D1 metadata record equals the former `metadata.json` fields, and Finds gives the same poster, year, Letterboxd link and poster coverage over either, for a Film with both ids, a TMDB-only Film and a Film without metadata | `tests/canonical-catalog-metadata.mjs` |
| The two Letterboxd Sync ports read the named keys in one statement, never the whole cache and never the mirror; an unreadable row is a failure | `tests/metadata-cache.mjs` |
| The D1 titles equal the `titles.json` record of the same facts | `tests/canonical-catalog-titles.mjs`, `tests/canonical-admin-dictionaries.mjs` |
| A failed read is a refusal or a named degradation; the stand-in reads no leftover mirror | the three files above and `tests/canonical-footer-export.mjs` |
| A new code line that names a mirror object fails | `tests/canonical-catalog-titles.mjs`: an exact count per file, and the four mirror loads must sit in the two writers behind the freeze |
| No read route, page or MCP read tool reads a mirror object, in all eight storage scenarios | `tests/get-write-audit.mjs` |

The parity is on synthetic rows in the real column shapes and the full migration chain. It does not compare production data.

## Remaining work

1. **Letterboxd Sync leaves the metadata cache.** `letterboxdTmdbOf` and `describeFilms` still take the TMDB id and label from the cache, now by key. Moving them to canonical D1 changes the identity a removal and rated-admission retention act on (a contested claim is `null` there, and a Film without a Letterboxd claim is not found by its lid), so it needs a decision and a read-only production comparison first. It blocks AIR-820.
2. **The degraded page of ADR 0177** (`src/mirror-read.js`) is named by the D8d1 row but reads none of the three objects. Removing it changes what the page shows during a temporary D1 failure: a product decision, separate from the mirrors here.
3. **AIR-820** stops the writers: the `metadata_sync` stage, the EPG localization mirror step and the metadata-cache mirror.
4. **AIR-821** deletes the objects, after the offline scripts above have another source or are retired.
