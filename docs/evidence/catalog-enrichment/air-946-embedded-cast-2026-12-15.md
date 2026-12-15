# AIR-946 O3c — embedded cast set read — 15 Dec 2026

Offline. SQLite 3.45.1 on this machine. VM steps are not billed `rows_read` and not an isolate peak. The set-query was not kept.

The candidate replaced eight runs of `CREDIT_SELECTION_SQL` with one `EMBEDDED_CAST_SQL`. Each Film kept an indexed `LIMIT`, but the limit was a correlated `rowid IN (SELECT rowid … LIMIT n)` and a second fetch of those rows. The credit count was also rewritten from `film_id IN (SELECT value FROM json_each(?))` to `json_each LEFT JOIN`.

Complete selection, canonical mode, rank index from `migrations/staged/film-person-credit-record-rank.sql`, 8 asked Films and 8 unrelated Films, limit 201, `ANALYZE`. Both queries return the same shape of rows. `person_alias` and `film_person_credit` exist and are empty, so the legacy arm is present and limited to 0.

| credits per Film | eight single-film selections | one set statement | count, old `IN` | count, `LEFT JOIN` |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 12,644 VM steps | 19,734 (1.56×) | 387 | 567 |
| 200 | 2,275,967 | 2,276,655 (~1×) | 12,995 | 25,783 (2×) |

On a small cast the set statement does more work. On a large cast the name-fact subqueries dominate and the statements tie, while the new count is twice the old one. The old count already seeks the asked Films. The reader on `main` is unchanged.

`GET /api/catalog/available` on the existing watchlist fixture is empty in both person modes: the only airing catalog film is a watchlist member. That fixture is not a nonempty cast measurement. The 1,100-film Watchlist concurrent peak is not in this note.
