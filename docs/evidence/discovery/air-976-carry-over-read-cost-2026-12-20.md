# AIR-976: carry-over checks and read cost (offline, 20 Dec 2026)

Offline checks for [ADR 0267](../../adr/0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md) (Accepted), made with `scripts/air-976-carry-over-measure.mjs` on the **real migration chain** (local SQLite, the shipped `findsPageQuery` of `src/published-epg.js`). It reads no production state; the column `discovery_replayed_at` exists only in the temporary database, added by an `ALTER` that stands in for the migration that implementation will propose. The script asserts every claim below and exits non-zero on a failure. Times are the median of 15 runs on a local stand-in and are **not** D1 times; plans, row counts and assertions are the evidence. Applies only to this synthetic data. Replaces the first version of this file (HEAD 87c3a6e), whose B fixture had 100 conflicting addresses in the complete case.

Data: run A has 7000 discovery slots over 5 000 Films with a prediction pointer each (legacy `prediction_pointer` join, the production seam). Run B (pinned) has 400 title-match rows: 300 on addresses A also holds (indices 0 to 299) and 100 elsewhere (20 000 to 20 099); the replay assigns indices 300 onward, which are A's addresses. The address sets are disjoint and the script asserts that `COUNT(*)` equals `COUNT(DISTINCT channel, start)` in B for every case.

## Read cost

| B state | B rows | Page and shows today (two statements) | One statement, page and shows | Completed read today | Completed read, carry-over |
| --- | --- | --- | --- | --- | --- |
| B empty | 400 | 0 rows, 0.24 ms + shows 0 rows, 0.09 ms | 16 Films + 16 shows, 38.03 ms | 0 rows, 0.08 ms | 6700 rows, 12.97 ms |
| B half filled (3500) | 3900 | 16 rows, 12.56 ms + shows 16 rows, 0.92 ms | 16 Films + 16 shows, 36.17 ms | 3500 rows, 3.79 ms | 6700 rows, 13.74 ms |
| B complete (7000), carry-over off | 7400 | 16 rows, 20.54 ms + shows 16 rows, 1.91 ms | 16 Films + 16 shows, 24.4 ms | 7000 rows, 8.59 ms | 7000 rows, 10.32 ms |

Plans: the single statement and the completed read use `SEARCH s USING INDEX published_epg_show_by_generation` for both run ids and one `SEARCH o USING INDEX published_epg_show_by_generation (programme_run_id=? AND start_ms=?)` per carried row for the occupancy test; no `SCAN published_epg_show`. The page keeps its `USE TEMP B-TREE FOR GROUP BY` and `ORDER BY`. With the carry-over off the single statement returns the current page (asserted). With B empty it returns 16 Films and 16 shows where the current SQL returns none.

## Consistency of the page and its shows (review finding 1)

With B empty of discovery rows, the page selects 16 Films. The other address of each selected Film is already held by a B title-match row, so the **16 free addresses** are the ones the first read returned. Between the page and its shows B takes exactly those 16 addresses with 16 other qualifying Films (`tmdb_1300` to `tmdb_1315`, each with a prediction pointer); the script asserts 16 replacements, B grows by 16 rows with every address still unique (416 distinct addresses of 416 rows), and that the replacements are the eligible Finds of B (the current page SQL over B alone returns exactly them). The two-statement read with an unchanged pair returns **16 shows before and 0 after** (asserted), and the route drops Films with no shows (`catalogAvailable`, shared with `GET /api/enrichment/view`). A fresh single statement returns 16 Films, with shows for 16 of them (asserted), from one snapshot, so no interleaving between ids and shows exists.

The mark between pair resolution and execution (asserted): the pair resolves to carry-over A; B is then marked (one change); the bound statement still serves A (16 Films, each with shows, including Films B does not hold); a fresh resolution gives no carry-over and the fresh read serves B only (the 16 replacement Films, each with shows).

## Film identity (review finding 2)

One Film `film:42` with TMDB 42 and Letterboxd `lbx42`, both trusted. A holds `tmdb_42`; B lists `lbx42` as a member. A also holds the member key `lbx77`, which B no longer lists. In the completed read with the carry-over on (asserted): `tmdb_42` is **not carried** (claim join), `lbx77` is **not carried** (member key), ordinary `tmdb_` keys are carried. So the Film is not in both lists and no catalog entry with a null TMDB identity appears.

## The mark (review finding 3)

- Without the column the writer fails with `no such column: discovery_replayed_at`; the probe on `pragma_table_info` returns 0 before the column and 1 after, so a probing writer writes nothing before the migration.
- The guarded update (`... AND discovery_replayed_at IS NULL AND programme_run_id = pinned`) reports 1 change the first time and 0 the second; the `COALESCE` form still reports 1 matched row after the mark. The first mark is kept; a run that is not pinned reports 0.
- Selection over A, B, C (asserted): B pinned, B unmarked, A marked: A. C pinned, B unmarked: A. B marked while pinned: carry-over off. C pinned after B marked: B, and A is never chosen again. No earlier marked run: none.

Not established: D1 latency and rows read of these statements, the effect of the real Watchlist and ratings sizes, the real overlap between A and B, and the behaviour of the signature and queue rebuild (not exercised offline here; ADR 0267 decision 5 states the required pairing).
