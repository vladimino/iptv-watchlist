# AIR-976: read cost of the carry-over (offline, 20 Dec 2026)

Offline measurement for [ADR 0265](../../adr/0265-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md) (Proposed), made with `scripts/air-976-carry-over-measure.mjs` on the **real migration chain** (local SQLite, Node `node:sqlite`, the shipped `findsPageQuery` of `src/published-epg.js`). It reads no production state. Times are the median of 15 runs on a local stand-in and are **not** D1 times; the plans and row counts are the evidence. Applies only to this synthetic data.

Data: run A has 7000 discovery slots over 5 000 Films with a prediction pointer each (legacy `prediction_pointer` join, the production seam); run B (pinned) has 400 title-match rows, 300 of them on a broadcast A also holds. B is empty, half filled (3 500 slots, the same broadcasts A held) or complete (7 000, carry-over off because the pinned run is marked).

| B state | Statement | Current SQL | Carry-over SQL |
| --- | --- | --- | --- |
| B empty | Finds page statement | 0 rows, 0.23 ms | 16 rows, 25.67 ms |
| B empty | Shows of the page | 0 rows, 0.1 ms | 16 rows, 2.12 ms |
| B empty | Completed read (assigned rows) | 0 rows, 0.08 ms | 6700 rows, 10.66 ms |
| B partly filled (3500) | Finds page statement | 16 rows, 11.91 ms | 16 rows, 28.68 ms |
| B partly filled (3500) | Shows of the page | 16 rows, 0.99 ms | 16 rows, 3.01 ms |
| B partly filled (3500) | Completed read (assigned rows) | 3500 rows, 4.98 ms | 6700 rows, 16.81 ms |
| B complete (7000), carry-over off | Finds page statement | 16 rows, 21.01 ms | 16 rows, 20.11 ms |
| B complete (7000), carry-over off | Shows of the page | 16 rows, 1.81 ms | 16 rows, 1.81 ms |
| B complete (7000), carry-over off | Completed read (assigned rows) | 7000 rows, 11.39 ms | 7000 rows, 10.13 ms |

Plans of the carry-over statements (B empty): the page uses `SEARCH s USING INDEX published_epg_show_by_generation (programme_run_id=? AND start_ms>? AND start_ms<?)` for both run ids and one `SEARCH o USING INDEX published_epg_show_by_generation (programme_run_id=? AND start_ms=?)` per carried row for the occupancy test; the shows statement and the completed read use the same two searches; no `SCAN published_epg_show`. The page keeps its `USE TEMP B-TREE FOR GROUP BY` and `ORDER BY` as today.

Reading:
- With B empty the current SQL returns 0 Films and the carry-over 16: the page is not empty, which is the point of the ADR.
- With B half filled the page statement costs about 2.4 times the current one locally (11.9 to 28.7 ms), the shows statement about 3 times (1.0 to 3.0 ms), and the completed read serves 6 700 rows instead of 3 500 (3 500 of B plus 3 200 of A not occupied in B).
- With the carry-over off (pinned run marked) the carry-over statement matches the current one (21.0 and 20.1 ms) and returns the same rows.
- Consistency: the page and its shows statements are fed the same `(pinned, carry)` pair; in every row of the table above they return the same Films, so a mark written between two statements cannot split them once the request has resolved the pair (ADR 0265 decision 2).

Not established: D1 latency and rows read of these statements, the effect of the real Watchlist and ratings sizes, the real overlap between A and B.
