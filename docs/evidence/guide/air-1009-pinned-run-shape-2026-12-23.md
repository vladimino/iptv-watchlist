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

## Offline query plans (synthetic, no production call)

Local SQLite 3.55.0 with the real table columns and the indexes `published_epg_show_by_generation` and `published_epg_show_by_film`: four runs of 19,214 synthetic rows, 576 channels, starts spread over `[now − 72 h, now + 24 h)`, page `LIMIT 32`, median of 21 executions.

| Statement | Plan | Median |
| --- | --- | ---: |
| Page later than a cursor, lower bound = cursor start | range seek on `(programme_run_id, start_ms)`, temp B-tree for the last two order terms | 0.05 ms |
| Page earlier than a cursor, upper bound = cursor start | same | 0.05 ms |
| Page of one channel (filter on `channel_id`, no channel index) | range seek on the run, rows filtered | 5.5 ms |
| Revision token (`COUNT(*)`, `COUNT(canonical_film_id)`, `MAX(rowid)`, `TOTAL(start_ms)` of one run) | seek on the run, all its rows | 7 ms |

Cost of the whole-window identity read that the channel list reuses was measured earlier: 11 statements, 266,881 rows read, 573 ms median locally ([report](../film-person/air-997-programme-window-one-batch-2026-12-22.md)). That window ends 24 hours ahead.

### Limits

Synthetic distribution (no rows beyond +24 hours), local SQLite times (not D1 times), no identity statements, no network. Production cost is an acceptance item of the implementation.
