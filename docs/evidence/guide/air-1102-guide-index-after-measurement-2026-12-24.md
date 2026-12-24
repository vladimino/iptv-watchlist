# AIR-1102: the «Программа» index after the cheaper reads and payload (24 December 2026)

AIR-1102, PR #2184. Read-only (L0). All times UTC. A measurement, not an owner acceptance. Baseline: [AIR-1046 production measurement](air-1046-guide-production-measurement-2026-12-24.md).

## Version

PR #2184 was deployed at 18:31:14 as Worker version `9b6e6d60`. A secret change at 18:31:45 produced version `73382178` on the same code; every `/api/guide/*` request logged from 18:31 to 18:49 was answered by `73382178`.

## Real requests

Workers Observability (`telemetry/query`, events of `iptv` matching `/api/guide`, queried 18:49). The owner used `/guide` after the deploy. All 8 requests answered `200` with outcome `ok`. Milliseconds.

| Route | Requests | Wall | CPU |
| --- | ---: | --- | --- |
| `GET /api/guide/index` | 2 | 1156 (18:33), 1849 (18:41) | 466, 769 |
| `GET /api/guide/cards` | 6 | min 304, median 354, max 1960 | min 28, median 38, max 51 |

Baseline index over 69 requests: wall median 1341 / p95 2084, CPU median 552 / p95 971. One earlier request on the same publication before this change was 1269 wall, 545 CPU. **Two index samples lie on both sides of the baseline median and inside its p95: no latency or CPU improvement, and no regression, is shown.** The card route was not changed.

## `rows_read` of one index read

Replay at 18:48 through the D1 `query` API, database `iptv`, publication `e0d9baed` (generation 548), marked replayed (no carry run). The old statements (the parent of the #2184 merge) and the new ones were captured by running `guideIndex` of each tree on the test fixture, and both sets ran against the same data within one script. The statement texts sent were compared with the captured ones by length and hash (marks statements excepted: they were written from the source). Every statement reported `rows_written` 0.

| Part | Before | After |
| --- | ---: | ---: |
| head, show rows, unattached keys, retirement decisions | 18,589 | 18,589 |
| identity: Films, redirects, claims, evidence | 281,238 | n/a |
| identity: one set statement and the redirect table | n/a | 157,765 |
| channel categories and channels | 2,229 | 2,229 |
| Watchlist marks | 14,932 | 398 |
| watched marks | 8,650 | 3,970 |
| **Total** | **325,638** | **182,951** |

That is 142,687 rows (44%) fewer on the same data. The baseline's figure was about 328,000 on 18,940 show rows; this replay had 18,565. The small authority, schema and channel-revision statements are not included, as in the baseline. Summed D1 `meta.duration` of the identity statements was about 303 ms before and 204 ms after; these are separate HTTP queries, not the route's batch.

The old and new identity answers had the same number of Films (7,316), claims (9,166) and evidence rows (1,421). The redirect answers differ by design: the new statement returns the whole table (15 rows) and the Worker cuts it to the edges (13).

## Index payload (reconstructed)

Both shapes were built from the same replayed rows: 18,565 shows, 7,316 Films, 563 channels, 291 `title_duration` shows.

| Bytes | Old shape | New shape | Change |
| --- | ---: | ---: | ---: |
| JSON | 2,113,139 | 815,491 | -61% |
| gzip | 433,893 | 227,572 | -48% |

The baseline reconstruction after the publication was 2,150,035 and 436,418.

## Limits

- Replay and reconstruction, not the live response: the response bytes of the route were not read (no Access login), and D1 does not attribute `rows_read` to a logged request here.
- The reconstruction takes every row with a stored canonical Film id and does not re-run the Worker's identity verdicts; the epoch is a placeholder; marks are the replayed ones; gzip was computed in the query sandbox, not observed on the wire.
- Equality of the old and new marks and identity rows on production data was not compared row by row; `tests/identity-set-parity.mjs` covers it offline.
- The carry-over read (between a publication and its replay mark) was not measured.
