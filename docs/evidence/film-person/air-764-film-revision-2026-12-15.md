# AIR-764 — film revision follows a credit change

15 Dec 2026. Offline scratch sqlite. No production read or write, no migration, no flag.

A credit insert or a null `character` / `source_value` fill bumps `canonical_revision` kind `film` for that film, in the same batch as the Person. A stored credit sent again does not, including beside a new alias or a Person receipt. `mergePersons` and `splitPerson` bump each distinct film of a record whose holder moves, once. A stored replay bumps nothing. `mutateFilm` and `mergeFilms` already bump their films. The Person shadow's `recordWriteStatements` carries no credit rows, and a key-row rejection does not write a credit.

The effect predicate is the credit upsert's own `WHERE`. It is pinned in the batch before the credit writes. A Film revision that moved is `film_person_revision_conflict`. A set that no longer matches, with the revisions unchanged, is `film_person_precondition`.

`PERSON_STATEMENT_CAP` is 68. The previous 66 had no room for the pin and the bump. D1 does not limit a batch to 66 statements: a batch is one query, and the limit these statements meet is 100 bound parameters. The pin and the bump each bind one JSON list. The 19-person merge bound is unchanged.

Measured on the ordinary writer, scratch sqlite, 8 films, two records of one native key, four credits each (15 Dec 2026):

| Batch | Statements | SQL text after binding |
| --- | --- | --- |
| One evidence write, four new credits | 16 | 11.8 KB |
| Merge of those two records | 29 | 15.8 KB |

The merge batch contains one film pin, one film upsert and the two Person bumps. `EXPLAIN QUERY PLAN` of the moving-record credit lookup is `SEARCH` on `film_person_credit_record_by_record (record_id=?)`, then `json_each`. It is not a scan of the credit table.

`tests/canonical-person-film-revision.mjs` covers two credits of one film, alias-only beside a stored credit, a stored credit beside a new one, a null fill, a receipt whose target stays the Person at `planned_revision+1`, effect-set drift, a racing Film writer on evidence, merge and split, a stale Person merge, an untouched film, and replay. The catalog reader is unchanged. `person_reader.ready` stays false.
