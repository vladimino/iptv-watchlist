# AIR-708 reader floor (offline)

29 Nov 2026. Offline only: SQLite stand-in and the pure policy/event functions. No production read or write, no migration, no repair run.

What this stage delivers, and does not:

- `liveCoverageObligations` counts live EPG `film_facts` and `film_identity`. Freshness, the footer and the Monitor use it. An exact passed generation with that count above 0 is `partial`, not `current`.
- `dueResults` skips `film_identity`. The cross-run sweep does not settle that kind. No obligation is inserted and the snapshot still stops on a local identity refusal.
- `repair_exhausted` and `repair_stalled` are derived from existing columns (`owner_epoch`, `created_at`, `settled_at`, `code`). The reader does not select `resolved_target` or `repair_outcome_id`.
- `outcomeEvent` renders `repaired` with null counters when those columns are absent, and an unknown outcome as `hold: unknown_outcome`. `outcomeInsert` still rejects `repaired`. The stored CHECK is unchanged.

The Monitor run read stays one statement: the counts are scalar subqueries of that statement, plus the existing conditional prior lookup.
