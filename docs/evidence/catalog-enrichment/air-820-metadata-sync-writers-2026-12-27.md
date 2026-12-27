# AIR-820: what the `metadata_sync` writers still do in production (L0)

**Date:** 2026-12-27 (UTC, about 17:05). **Source:** production D1 `iptv` (`SELECT` only), R2 object listing, Worker logs of the last 7 days, the read-only MCP tools `feature_flags` and `epg_status`. No write, flag, run or deploy. **Code:** `main` `0d66a80bb`.

## State

| Fact | Result |
| --- | --- |
| Watchlist authority | `d1`, writes `open`: every new EPG run is pinned to a snapshot, so `pending` is empty and it starts at `epg` |
| Film/Person marker | `d1`, `open`: `titles.json` and `people.json` are frozen |
| `metadata_sync` receipts | 29, all `applied`; first 2026-11-17T16:02:01Z, last 2026-11-20T16:01:48Z |
| `metadata_cache` | `d1`; 439 rows; `cache_generation` = `mirror_generation` = 45 (no mirror repair owed); newest `metadata_at` 2026-11-20T16:00:52Z |
| `metadata.json` | 1,447,490 bytes, last modified 2026-11-20T16:01:50Z |
| `titles.json` | 3,148 bytes, last modified 2026-11-15T16:01:12Z |
| `people.json` | 406,659 bytes, last modified 2026-11-15T16:01:18Z |
| Logs, 7 days | no match for `metadata_sync_breakdown`, `/api/sync/metadata` or `metadata_cache_` |
| Latest EPG run | `complete`, published 2026-12-27T16:12:11Z |

**Reading:** none of these writers has written since 20 November. Retiring them changes nothing production does today.

## The D1 cache readers against canonical D1

TMDB id of the cache record against the trusted, non-conflicting TMDB claim of the Film holding the trusted Letterboxd id.

| Set | Total | Same | Differ | Canonical only | Cache only | Neither | Without canonical Film |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Current Watchlist snapshot members | 437 | 361 | 0 | 70 | 4 | 2 | 0 |
| All cache rows | 439 | 435 | 0 | 0 | 4 | 0 | 0 |

`letterboxdTmdbOf` therefore answers `null` today for 72 current members, 70 of which canonical D1 identifies. The reason for the 4 cache-only rows was not investigated.

**Limits:** one point in time; the query approximates the canonical reader and is not its code. Logs cover 7 days; the older silence rests on receipts and object times.
