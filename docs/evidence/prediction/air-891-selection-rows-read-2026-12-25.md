# AIR-891: rows read of the film_id selection statements (25 Dec 2026)

Offline only: `scripts/air-891-selection-scale.mjs` on the real migration chain in workerd D1 (Miniflare), synthetic catalog of production shape (15,400 Films, 1,500 redirects, 5 publications of 19,200 rows, 5,000 predictions, 2,000 Watchlist entries). No production read or write.

## Cause

1. Hot and earliest-start facts were correlated per-Film subqueries (redirect recursion and claim probes) evaluated for every admitted Film in every whole-catalog statement.
2. SQLite flattened the nested content-policy relation and copied its `replace` chains into every reference. With the real policy the local engine refused the statements (`SQLITE_NOMEM`).
3. `inspect` scanned the whole catalog for named Films; `diagnostics` ran three whole-catalog statements.

## Measured rows read, scale 1.0

"Before" is the previous `src/` with the content policy **replaced by a stub** (`'clear'` for every Film), because the real one does not run locally; "after" uses the same stub. The last column is the fixed code with the real policy.

| Step | Before (stub) | After (stub) | After (real policy) |
| --- | ---: | ---: | ---: |
| One page of 100 | 2,604,434 | 713,095 | 773,275 |
| `select(100)` | 2,505,117 | 502,764 | 531,159 |
| Diagnostics (3 statements) | 7,752,503 | 888,092 | 948,272 |
| Inspect one Film | 2,574,043 | 68 | 69 |
| `select(100)`, Hot and Watchlist held (Cold, 9 statements) | 3,914,495 | 1,474,659 | 1,527,256 |
| Recovery facts (once per runtime) | 109,997 | 65,000 | 65,000 |

Largest single statement after the fix: about 0.9M rows (diagnostics, real policy), 0.65 s of local wall clock; local timing is not a production prediction.

## Not proven

Production `rows_read` and latency were not measured. A page still grows linearly with the catalog; a further reduction would need a materialized or indexed ordering, which is a design change.
