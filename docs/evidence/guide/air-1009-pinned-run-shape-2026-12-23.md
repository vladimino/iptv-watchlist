# AIR-1009: horizons and shape of the pinned run's show rows (23 December 2026)

[AIR-1009](https://trello.com/c/XVycwjvf) · read-only production observations plus an offline query-plan check. Input to [ADR 0284](../../adr/0284-programme-section-choose-films-by-tv-channel.md).

## Horizons (contract)

The scan reads 72 hours back and 168 hours (7 days) ahead ([EPG horizons](../../reference/domain/epg-horizons.md)):

| Rows | Stored ahead of publication |
| --- | --- |
| Reliable Watchlist title matches | up to `EPG_RETAIN_FUTURE_MS`, 168 hours |
| Films outside the Watchlist (`basis='discovery'`) | `EPG_HOT_FUTURE_MS`, 24 hours |

The reader window of the main page shows `[now − 72 h, now + 24 h)` ([ADR 0114](../../adr/0114-film-availability-lifecycle.md)); stored rows further ahead are hidden there until the clock reaches 24 hours before them.

## Production observations

Read-only `SELECT`s over `published_epg_show` of the pinned run, made on 23 December 2026 (UTC) by the session that coordinated the card. The author of this file did not repeat them and did not see the statement texts or raw output; the figures are as reported. No write.

| Fact | Value |
| --- | ---: |
| Show rows of the pinned run | 19,214 |
| Distinct channels | 576 |
| Rows with `canonical_film_id` | 19,214 (all) |
| Rows that started 0 to 24 h before the first observation | 4,503 |
| Rows that started 24 to 48 h before | 4,612 |
| Rows that started 48 to 72 h before | 4,600 |
| Rows that start in the next 24 h | 431 |

The run was published at 2026-12-22T16:11Z and marked `discovery_replayed_at` at 16:41:57Z.

A further `SELECT` bucketed the rows by day counted from publication and found rows in every day bucket 0 to 6: Watchlist title matches are stored up to +168 hours. Its counts were not reported.

**Reading.** The current publication carries the 72-hour archive and stores Watchlist matches for the week ahead. A 24-hour limit applies to non-Watchlist rows (from publication) and to what the main page displays (from now), not to what is stored.

### Limits

- One run; the exact observation times were not recorded.
- A non-null `canonical_film_id` does not show that the identity resolver accepts the row.
- Counts per day bucket beyond +24 hours, the split by `basis`, the number of distinct Films, and D1 latency or `rows_read` were not reported.
- The 30 minutes between publication and replay mark is one observation, not a distribution.

## Offline query plans, one run (synthetic, no production call)

Local SQLite 3.55.0 with the real table columns and the indexes `published_epg_show_by_generation` and `published_epg_show_by_film`: four runs of 19,214 synthetic rows, 576 channels, starts spread over `[now − 72 h, now + 24 h)`, page `LIMIT 32`, median of 21 executions.

| Statement | Plan | Median |
| --- | --- | ---: |
| Page later than a cursor, lower bound = cursor start | range seek on `(programme_run_id, start_ms)`, temp B-tree for the last two order terms | 0.05 ms |
| Page earlier than a cursor, upper bound = cursor start | same | 0.05 ms |
| Page of one channel (filter on `channel_id`, no channel index) | range seek on the run, rows filtered | 5.5 ms |

Cost of the whole-window identity read that the channel list reuses was measured earlier: 11 statements, 266,881 rows read, 573 ms median locally ([report](../film-person/air-997-programme-window-one-batch-2026-12-22.md)). That window ends 24 hours ahead.

### Limits

Synthetic distribution (no rows beyond +24 hours), local SQLite times (not D1 times), no identity statements, no network. Production cost is an acceptance item of the implementation.

## Offline measurement under carry-over, real migration chain

Node 22.24.0 `node:sqlite` 3.54.1 on the schema of the whole migration chain, 23 December 2026. Synthetic: carry run of 19,214 `discovery` rows; pinned run holding none, half or all of the same slots; 576 channels; 6,500 Films with a TMDB claim (one in five also Letterboxd); 1,000 pinned members; window `[now − 72 h, now + 168 h)` (no rows beyond +24 h); page `LIMIT 32`; medians of 9 (page), 3 to 5 (window). The predicate is `effectiveRows` of `src/published-epg.js` and the capture `identitySetSpecs` of `src/film-aggregate-resolver.js`, imported.

Forms compared:

- **naive:** one statement, `effectiveRows('s')` (`programme_run_id IN (?,?) AND …`) with cursor, order and limit;
- **per-run:** `WITH p AS MATERIALIZED (pinned branch ORDER BY … LIMIT 32) SELECT * FROM p UNION ALL SELECT * FROM (carry branch AND start_ms <= p's last start when p has 32 rows ORDER BY … LIMIT 32) ORDER BY … LIMIT 32` (mirrored for «earlier»). Its rows equalled the naive rows in every case.

| Median, ms | pinned none | pinned half | pinned all |
| --- | ---: | ---: | ---: |
| Page later, per-run / naive | 1.0 / 15.5 | 0.9 / 7.7 | 0.9 / 8.7 |
| Page earlier, per-run / naive | 0.9 / 52.8 | 1.7 / 24.3 | 1.6 / 32.1 |
| One channel later, per-run / naive | 2.5 / 1.9 | 3.8 / 3.1 | 4.8 / 4.3 |
| One channel earlier, per-run / naive | 6.4 / 5.5 | 8.9 / 8.1 | 12.9 / 11.7 |
| Page batch: page statement and capture over bound ids | 2.4 | 3.0 | 3.3 |
| Same with the page query embedded in the capture | 7.0 | 9.6 | 9.4 |
| Window rows and capture, superset of both runs' ids | 220 | 205 | 251 |
| Window rows and capture, predicate embedded in the capture | 368 | 243 | 294 |
| Window rows and capture, pinned run only (reference) | 1 (empty) | 141 | 180 |

Window rows returned: 16,229, 9,607 and 19,214. Without the edge bound the per-run carry branch took up to 19 ms. A one-channel page is not helped by it, because the pinned run rarely fills a page for one channel. An independent review reported about 29,000 rows visited and about 200 ms for the naive form in its own world; this run did not reproduce that size of time, and rows visited were not counted here.

Limits: synthetic distribution, local engine, no network, no D1 statement or size limits exercised, `identityOfSet` evaluation time not included.

## Window index model, real migration chain

A throwaway script (not committed) on the same engine and schema, 23 December 2026. The server side is one transaction of the head, the window rows under `effectiveRows` (pin and ADR 0267 carry pick as subqueries, carried rows `basis='discovery'`) and `identitySetSpecs` / `identityOfSet` over the stored ids of both runs; window `[now − 72 h, now + 168 h)`. The client side is the view protocol of ADR 0284 decision 4. Marker gate, unattached keys, channel names and cards were not modelled.

Passed, with a full walk of the view equal to the index and without duplicates: pin move between index and card reads; replay mark with a marked predecessor; replay mark without one, with a row inserted behind; rows inserted behind inside an epoch; 70 shows at one start (page 24); one slot with two storage keys of one Film and a second Film; a show entering +168 h after the view reached the end; shows passing 72 h; a carried row on an occupied slot or with another basis; 30 shows inserted before the first visible card, which stays with the same count before and after it; the visible show removed, replaced by the next one.

| 19,214 pinned shows, 6,500 Films, 576 channels | carry run of 19,214 present | pinned run marked |
| --- | ---: | ---: |
| Index read and verdicts, median of 5 | 360 ms | 261 ms |
| Payload, JSON / gzip | 863,354 / 122,998 bytes | 863,354 / 122,998 bytes |

Payload is the `films` and `channels` parts with synthetic short ids; real ids and channel names add to it. These runs replace the page and cursor figures above as input to the ADR; those are kept as the record of the rejected form. Limits as above.
