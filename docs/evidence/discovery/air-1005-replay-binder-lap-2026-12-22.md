# AIR-1005: Discovery replay and the availability binder do not finish their lap on a slow D1 (RCA and offline acceptance, 22 Dec 2026)

Card: [AIR-1005](https://trello.com/c/yWVT8IZB). Two parts with different standing: the production facts come from a read-only investigation done before this change; the measurements are offline, on the real migration chain with synthetic data, at code `5ee9bff2` (before) and this change (after). No production call, run or write was made for this record. **Production acceptance is open:** it needs the next natural publications.

## What was observed in production

| Fact | Value |
| --- | --- |
| Generations affected | 5 of the last 10 |
| Sealed rows with a canonical Film on those | 38 to 52 % |
| Discovery rows on those | 115 to 469, where about 17,000 are normal |
| Volume, Dec 2026 | 9,040 observations with assigned slots (95 replay pages), 17,236 Discovery rows, 7,088 Films, about 290 sealed reference tuples (about 570 distinct ids) |
| Latency of one D1 query | 48 to 310 ms between generations |

## Mechanism (proven in code and reproduced offline)

1. **A constant that was a share.** The replay and the binder had 10 s of the chunk, which was a quarter of the 40 s chunk of AIR-352. AIR-682 gave the Workflow chunk 300 s; the 10 s stayed.
2. **A page that does not fit is read and thrown away.** One replay page made 41 sequential round trips before its write gate, most of them the identity resolver called with 16 ids at a time. From about 160 ms per round trip the page passed the 10 s, the gate dropped it and the cursor stayed. The next chunk read the same page.
3. **The binder never started.** It ran on the same deadline, after the replay.
4. **The series still completed.** With no candidate left the continuation record became `complete` while both laps were open, so nothing resumed them.
5. **The publish left the binder too much.** Attachment at publish had a budget of 150 identity statements and ran out at 144 to 169 of about 290 tuples.

## What changed

- The slice is a quarter of the chunk budget: 75 s of 300 s, 10 s of 40 s.
- The first replay page and the first binder page of a chunk are bounded only by the chunk's persist deadline, not by the slice. A chunk takes at most 12 pages of each.
- All identity ids of a page or of a publish go to the resolver in one call, and the independent reads of a page share one D1 batch.
- A series is not `complete` while the replay or binder lap of the pinned run is open. It continues inside its 12 chunks.
- The attachment budget is 800 statements.
- The stored status says what each lap did (`laps`, `lapPending`).

## Measurements

### A production-size lap, virtual clock

9,040 observations, 17,176 eligible slots, 7,088 Films, 290 tuples to bind and 5 rows the resolver can never attach, 20 undecided candidates, 300 s chunks. Each D1 round trip advances the clock by the stated latency; CPU time and queueing are not modelled.

| Latency per round trip | Before: chunks, rows assigned, tuples bound | After: chunks in the series | Replay lap ends in chunk | Binder lap ends in chunk | Rows assigned | Longest chunk |
| --- | --- | --- | --- | --- | --- | --- |
| 50 ms | 3, 1,641 of 17,176, 0 of 290 | 8 | 8 | 2 | 17,176 | 34 s |
| 160 ms | 3, 0, 0 | 8 | 8 | 2 | 17,176 | 95 s |
| 200 ms | 3, 0, 0 | 8 | 8 | 2 | 17,176 | 117 s |
| 300 ms | 3, 0, 0 | 9 | 8 | 9 | 17,176 | 145 s |

"Before" ends after 3 chunks because the series reported `complete`. After the change the 5 unattachable rows stay `NULL` and do not keep the series open. Every candidate was searched in the first three chunks in both versions.

### One page

`rows_read` is what local D1 (workerd) reports, on the same volume.

| Replay page (96 observations, about 182 rows) | Before | After |
| --- | --- | --- |
| Round trips, all / before the write gate | 48 / 41 | 16 / 10 |
| Prepared statements | 235 | 238 |
| `rows_read` | about 142,000 | about 110,000 (22 % less) |

| Binder page (16 tuples) | Before | After |
| --- | --- | --- |
| Round trips | 17 | 10 |
| Prepared statements | 34 | 28 |

**Read cost per chunk can rise on a fast D1.** At 50 ms the old chunk read 4 pages (about 0.57 million rows) and the new one reads up to 12 (about 1.3 million). A whole lap costs about 22 % less than before. A lap that used to be abandoned is now paid for in full: about 95 pages, 10.5 million rows. This matters beside the D1 overload work of AIR-993.

### Attachment at publish

Three claims per Film, all resolvable.

| Tuples | Before: attached, statements, round trips | After: attached, statements, round trips, `rows_read` |
| --- | --- | --- |
| 290 | 170, 150 (exhausted), 150 | 290, 177, 8, 36,131 |
| 600 | not measured | 600, 322, 12, 64,318 |
| 1,200 | not measured | 1,200, 642, 18, 128,726 |

The largest publish statement was about 65 KB against the repository cap of 90,000 bytes. One failed resolver batch can now leave every tuple of a publish `NULL`, where it used to cost one group of 16 ids; the publish still commits and the binder attaches them.

## Not established

- **Why D1 latency varies** between about 50 and 310 ms per query. This change makes the laps finish at those latencies; it does not lower them.
- **13 Dec 2026** is counted as affected by inference, not from a direct reading of its chunks.
- **15 Dec 2026** probably had a separate interruption ([AIR-952](air-952-discovery-resource-failure-2026-12-15.md)); this change does not claim to fix that one.
- Counts taken from Cloudflare analytics are sampled estimates.
- The behaviour of the real D1 under twelve pages per chunk. The clock here is virtual and one latency holds for a whole run.
- A series whose 12 chunks run out with a lap still open and no candidate left stops as before (`backlog_empty`). At the present volume both laps need 8 to 9 chunks.

## Tests

`tests/discovery-lap-progress.mjs` (a 14-page lap at each latency, plus an explicit calculation for 95 pages from the measured trips; `LAP_OBSERVATIONS=9040 LAP_FILMS=7088` uses the production volume) and section 9 of `tests/availability-binding.mjs`. Both fail on the code before this change: the cursor stays at the first key at 160 ms and above, the lap does not end at 50 ms, and 177 of 300 tuples attach.
