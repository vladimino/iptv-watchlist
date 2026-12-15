# AIR-764 — film revision follows a credit change

15 Dec 2026. Offline scratch sqlite. No production read or write, no migration, no flag.

A credit insert or a null `character` / `source_value` fill bumps `canonical_revision` kind `film` for that film, in the same batch as the Person. A stored credit sent again does not, including beside a new alias or a Person receipt. `mergePersons` and `splitPerson` bump each distinct film of a record whose holder moves, once. A stored replay bumps nothing. `mutateFilm` and `mergeFilms` already bump their films. The Person shadow's `recordWriteStatements` carries no credit rows, and a key-row rejection does not write a credit.

The effect predicate is the credit upsert's own `WHERE`. It is pinned in the batch before the credit writes. A Film revision that moved is `film_person_revision_conflict`. A set that no longer matches, with the revisions unchanged, is `film_person_precondition`.

`PERSON_STATEMENT_CAP` is 68. The previous 66 had no room for the pin and the bump. D1 does not limit a batch to 66 statements: a batch is one query, and the limit these statements meet is 100 bound parameters. The pin and the bump each bind one JSON list. The 19-person merge bound is unchanged.

Measured on scratch sqlite, 15 Dec 2026. Statement count does not grow with the film set. The pin and the bump each stay one statement. The bound values are one JSON list plus a count, not one parameter per film.

| Batch | Films that move | Statements | SQL text after binding | Pin VM-steps | Bump VM-steps |
| --- | --- | --- | --- | --- | --- |
| Evidence write, one new credit | 1 | 13 | 9.5 KB | | |
| Evidence write, four new credits | 4 | 16 | 11.8 KB | | |
| Evidence write, ten new credits | 10 | 22 | 16.4 KB | | |
| Merge, one film moves | 1 | 29 | 15.7 KB | 171 | 113 |
| Merge, ten films move | 10 | 29 | 16.2 KB | 577 | 788 |
| Split, one film returns | 1 | 33 | 17.6 KB | 173 | 113 |
| Split, ten films return | 10 | 33 | 18.5 KB | 579 | 788 |

The membership pin binds 6 parameters when films move (record-id list, distinct count, record-id list again, film-id list, revision pairs, pair count) and the bump binds 2 (`updated_at`, the same revision pairs). The evidence pin binds 4 (credit payload, length, revision pairs, pair count) and the same 2-parameter bump. A 20-film revision-pair JSON value is 372 bytes. The bump changes one `canonical_revision` row per distinct film in that list.

`EXPLAIN QUERY PLAN` of the moving-record credit lookup is `SEARCH` on `film_person_credit_record_by_record (record_id=?)`, then `json_each`. It is not a scan of the credit table. The pin and the bump plans are `SEARCH canonical_revision` by `(kind, id)` and `SCAN json_each`.

A CHECK failure classifies after the batch. `commit` then reads the authority once and, for each classified entity in order, one `canonical_revision` row, and stops at the first revision that moved (`film_person_revision_conflict`). Entities after that mismatch are not read. An unchanged revision with a set that no longer matches is `film_person_precondition`, after one revision read per classified entity.

`IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs` profiles the credit selection with the rank index dropped against the same database with `film_person_credit_record_by_rank` present: VM-steps 4540 → 4109. Rows stayed 21321 and statements stayed 1560. The core suite does not run this block.

`tests/canonical-person-film-revision.mjs` covers two credits of one film, two films in one merge, alias-only beside a stored credit, a stored credit beside a new one, a null fill, a receipt whose target stays the Person at `planned_revision+1`, a losing receipted write whose receipt stays pending, effect-set drift, a real `mutateFilm` racing evidence, merge and split, a stale Person merge, an untouched film, and replay. The catalog reader is unchanged. `person_reader.ready` stays false.
