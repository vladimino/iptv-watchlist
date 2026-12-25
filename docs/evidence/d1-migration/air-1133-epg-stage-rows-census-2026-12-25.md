# AIR-1133: published EPG staging rows and D1 size census, 25 December 2026

Read-only census of production D1 `iptv`. Nothing was written. The figures are the census of the card's coordinator as handed to the executor; the executor of the code change did not query production again.

| Measure | Value |
| --- | --- |
| D1 size | 4,760,825,856 bytes (limit 10 GB) |
| `published_epg_stage_row` | about 1.2M rows, about 1.7 GB |
| Of it from 497 repeated programme replacements of 7-13 November | about 1.4 GB |
| Stages (`published_epg_stage`) | 548, all `published` |
| Growth 24 November to 7 December | about 27 MB/day |
| Growth 8 to 24 December | about 108 MB/day, mostly the Person and credits backfill |
| Steady EPG growth | about 15 MB/day |

Cause, confirmed in the code: `commitPublish` and `commitReplace` (`src/published-epg.js`) copied the staged rows into the live tables and set the stage to `published` without deleting them; only the fence-refusal path deleted. The code change deletes them in the commit batch. The rows already stored are removed by a one-off cleanup, which had not been run at the time of this census ([cleanup record](air-1133-epg-stage-rows-cleanup-2026-12-25.md)).

Not measured: how much the reported D1 size falls after a delete. Record the size before and after the cleanup.
