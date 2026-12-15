# AIR-946 O3c — embedded cast reads — 15 Dec 2026

Offline, on main `495a7b79` (the merged Person baseline and O4a). No production read or write. Statement counts and `heapUsed` deltas are the sqlite stand-in, not billed `rows_read` and not an isolate peak.

`catalogEmbeddedCast` in canonical mode used to run `CREDIT_SELECTION_SQL` once per Film (eight statements for the eight-film fixture) and counted that Film's credit rows with `film_id IN (SELECT value FROM json_each(?))`. The page query is unchanged. The embedded path now reads one chunk of Films with `EMBEDDED_CAST_SQL`: the same canonical rank, cap, `probe_full` and name facts, each Film limited by its own indexed `LIMIT`, plus the person revision in that statement. The before/after credit count starts at `json_each` and left-joins that Film's rows. Identity proofs, revision fences and the closing person-mode read stay.

`tests/watchlist-routes.mjs` on that fixture, canonical versus the previous per-film read of the same eight Films (three credits each, plus eight other Films that must not be read):

| | statements | credit statements | rows returned | heapUsed delta |
| --- | ---: | ---: | ---: | ---: |
| before (recorded on the card) | 35 | 8 | 24 | 2,968,912 |
| after | 28 | 1 | 24 | 837,608 |

Legacy stays one statement and reads no credit row. Directors and actors of `b0` stay 1 and 2. `GET /api/catalog/available` on this fixture is still empty in both modes (the only airing catalog film is a watchlist member). That is the same eligibility, not a cast-cost proof.
