# AIR-1046: production measurement of the «Программа» read routes (24 December 2026)

[AIR-1046](https://trello.com/c/Q8uTLdmG), item 6 of the implementation breakdown of [ADR 0284](../../adr/0284-programme-section-choose-films-by-tv-channel.md). Read-only (L0). All times UTC. This is a measurement, not an owner acceptance.

## Method

| Source | What it gave |
| --- | --- |
| Workers Observability (`telemetry/query`, events of `iptv` matching `/api/guide`) | wall and CPU time, status and outcome of real requests, 23 Dec 19:31:52 to 24 Dec 13:38:35; a second query from 24 Dec 13:39 to 16:31 |
| D1 `query` API, `SELECT` only, database `iptv` | `rows_read` and SQL duration of the index route's statements, replayed at 15:20:38 and 16:29:36 |
| Payload reconstruction from the replayed rows | size of an index answer of the same shape, plain and gzip |
| `epg_status` (read-only MCP) and `published_epg_generation` | publication and replay times |

The statements were taken from `src/availability-reader.js` and its callees at `e8bdc921c` (captured by running `guideIndex` on the test fixture); `guide` routes are reads only ([read side effects](../../reference/api/read-side-effects.md), [guide API](../../reference/api/guide.md)). Every replayed statement reported `rows_written` 0. No route was called by this work: no Access token was available and the owner was not asked for a login. No sync, producer, flag, Task or Access change.

## Latency of real requests

All 186 logged requests answered `200` with outcome `ok`. Nearest-rank percentiles, milliseconds.

| Route | Requests | Wall min / median / p95 / max | CPU min / median / p95 / max |
| --- | ---: | --- | --- |
| `GET /api/guide/index` | 69 | 930 / 1341 / 2084 / 2713 | 364 / 552 / 971 / 1051 |
| `GET /api/guide/cards` | 117 | 193 / 337 / 1634 / 2372 | 10 / 25 / 48 / 71 |

Card requests carried 1 to 24 Films (22 of 117 carried 24). Several Worker versions were deployed during the interval, so these figures mix versions of the section. Server wall time excludes the download and the browser's work.

## `rows_read` of one index read

The publication of 24 December: previous run `4a9e9ac0` (generation 547) before, run `e0d9baed` (generation 548) after. Both replays were made with the pinned run marked replayed (no carry run).

| Statement | 15:20 rows_read | 15:20 ms | 16:29 rows_read | 16:29 ms |
| --- | ---: | ---: | ---: | ---: |
| head (marker, replay mark, carry pick) | 6 | 0 | 6 | 0 |
| window show rows | 14,826 | 190 | 18,940 | 132 |
| unattached keys | 6 | 0 | 6 | 0 |
| identity: Films | 40,756 | 428 | 48,306 | 543 |
| identity: redirects | 53,795 | 55 | 63,069 | 90 |
| identity: external ids | 111,360 | 193 | 127,362 | 146 |
| identity: retirement decisions | 4 | 1 | 4 | 1 |
| identity: evidence | 38,103 | 124 | 44,681 | 174 |
| channel categories and channels | 2,229 | 14 | 2,229 | 11 |
| Watchlist marks | 13,258 | 4 | 14,984 | 5 |
| **Total of these** | **274,343** | about 1,000 | **319,587** | about 1,100 |

The watched-mark statement, measured separately after the publication (7,358 Film ids), read 8,698 rows in 30 ms, so one index read is about **328,000 rows** on the new run. The small authority, schema and channel-revision statements are not included. Durations are D1 `meta.duration` of separate HTTP queries, not of the route's batch.

## Payload of the index (reconstructed)

| | 15:20 (before) | 16:29 (after) |
| --- | ---: | ---: |
| Shows | 14,818 | 18,932 |
| Films | 6,483 | 7,342 |
| Channels | 554 | 563 |
| JSON bytes | 1,710,045 | 2,150,035 |
| gzip bytes | 353,633 | 436,418 |

The ADR estimate on 19,214 synthetic shows was 863 KB of JSON and about 123 KB compressed; the reconstruction on real data is about 2.5 and 3.5 times that at a similar show count.

Reconstruction limits: every row with a canonical Film id is counted (the Worker's identity verdicts are not re-run), mark values are written as `0`, the epoch is a placeholder, and gzip was computed in the query sandbox, not observed on the wire (the edge may use another encoding or level). The figures are close estimates, not the response bytes.

## Publication cycle observed

- Run `e0d9baed`: `published_at` 16:01:20, row created 16:02:41, marked replayed 16:10:02 (about 9 minutes after `published_at`). The previous run was marked at 16:39:18 on 23 December.
- Show rows starting within 24 hours after each query: 308 at 15:20 (the previous publication was almost a day old) and 4,271 at 16:29. Days +1 to +6 held 71 to 217 rows each after the publication.
- `GET /api/guide/*` requests logged between 13:39 and 16:31: **none**. So no real request was observed across or after this publication up to 16:31; see the follow-up below.

## Natural use

The section was requested on both days (23 Dec 19 to 23 h, 24 Dec 08 to 13 h) by a desktop browser with a `/guide` referrer; no automated user agent and no mobile one. The same interval had repeated deploys of the section, so the logs cannot separate checking a change from choosing a film. No claim about natural use is made from them.

## Not measured

- Any request during the replay window (16:01 to 16:10): none occurred (the index latency after the publication is in the follow-up below); this work's two statement replays (15:20 and 16:29) also fell outside that window, so the carry-over read has no production `rows_read`.
- `rows_read` and payload of `/api/guide/cards`, and the live response bytes of either route (needs an authorized HTTP read).
- D1 query insights (`d1QueriesAdaptiveGroups`) did not list the index's head and show-row statements, so they could not confirm the replayed `rows_read`; the cause is not established.
- The commit of the deployed Worker versions was not matched to `e8bdc921c`.
- Mobile use and owner acceptance.

## Follow-up: requests after the publication (24 December, queried 16:58 UTC)

The owner confirmed using `/guide` after the 16:01 publication (roughly 16:10 to 17:00), favourites included. Workers Observability (`telemetry/query`, events of `iptv`, 16:01 to 16:58) showed requests from 16:49:13 to 16:54:11 only; why nothing is logged earlier in the owner's approximate range is not established. All 18 requests of the routes below answered `200` with outcome `ok`. Milliseconds; nearest-rank percentiles (with fewer than 20 samples p95 is the maximum).

| Route | Requests | Wall min / median / p95 / max | CPU min / median / p95 / max |
| --- | ---: | --- | --- |
| `GET /api/guide/index` | 1 | 1269 | 545 |
| `GET /api/guide/cards` | 8 | 270 / 353 / 1211 / 1211 | 16 / 24 / 73 / 73 |
| `GET /api/channel-favourites` | 8 | 7 / 20 / 36 / 36 | 0 / 0 / 5 / 5 |
| `POST /api/channel-favourites` | 1 | 33 | 2 |

- Card requests carried 3 to 24 Films. Two Worker versions answered (`0ce4e477` up to 16:51:24, `7b025bf9` from 16:52:42).
- This is the first observed index read on the new publication. One sample is not a latency distribution; it is close to the earlier median (wall 1341, CPU 552), from a different version mix.
- The one index request came after the run was marked replayed (16:10:02), so the replay window is still unobserved.
- One favourites write is logged in the queried window (16:01 to 16:58). The same route adds and removes, and the logs as read here do not say which it was; a second write was not seen.
- Response bytes are not in these logs.

## Notes on the figures above

- The watched-mark statement was given 7,358 Film ids, the 16:29 reconstruction holds 7,342 Films. The id set of that separate measurement was not recorded, so the difference of 16 is not reconciled.
- The [ADR 0284](../../adr/0284-programme-section-choose-films-by-tv-channel.md) estimate (863 KB, 123 KB gzip) has `films` as `[filmId, runtime]`. The Watchlist and watched marks were added to `films` later (AIR-1044), so the two payload shapes differ. Two `0` values add about 4 bytes per Film (about 29 KB of 2.15 MB), which does not explain the gap.
