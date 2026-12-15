# Canonical credit rank index: unnumbered admission candidate (AIR-764)

**Status:** not numbered and not applied. This page is not an apply GO and not a number assignment. A deploy applies nothing. Code rollback does not drop an index that a later apply creates. `person_reader.ready` stays false until this index is live and the other open gates close.

The approved DDL stays [`migrations/staged/film-person-credit-record-rank.sql`](../../migrations/staged/film-person-credit-record-rank.sql): one index, `film_person_credit_record_by_rank`, on `(film_id, role, CASE WHEN source='legacy' THEN 0 ELSE 1 END, source_ordinal, record_id, source)`. No table, row, CHECK, trigger, rank, order or cap changes.

[`scripts/film-person-credit-rank-candidate.mjs`](../../scripts/film-person-credit-rank-candidate.mjs) builds the admission text when called with a predecessor version. The text is one refusing guard (exact predecessor, the no-downgrade trigger, `film_person_credit_record` with `film_id`, `role`, `source`, `source_ordinal` and `record_id`, and the index absent), that DDL byte for byte, and one `schema_contract` bump to predecessor+1. It is not a file under `migrations/NNNN_*.sql`. The shared operator `scripts/d1-migration-window-production.mjs` and its reference are not extended until the owner assigns the number: a window that names an unnumbered file would be a second apply path. After numbering, the window is one single-file step in that existing operator, the same shape as `--window v77`.

## Chain at preparation (15 Dec 2026)

Repository head of this package: numbered chain ends at `0078_film_discovery_order.sql` (version 78). This package did not read production D1. AIR-944 records 0078 as applied at 11:23 Madrid on 15 Dec 2026, with independent acceptance still open; that record is not re-verified here. The owner assigned **0079** to the AIR-898 portrait schema (PR #1572). This package does not use 0079 and does not reserve the following number. The offline test's successor is predecessor+1 of the repository head at preparation (78), which is how the builder works, not a claimed migration number. Numbering waits until the live predecessor is applied and independently accepted and the owner assigns the next number. At that point the Controller re-reads the live predecessor and any migration that landed after 0078, and the candidate is rebuilt with that predecessor.

## What an assigned apply would do

After the owner assigns number `NNNN` and the predecessor `P` is the live complete version:

1. Rebuild the candidate with `{predecessor: P}` and place it at `migrations/00NN_film_person_credit_record_rank.sql` with the same guard, DDL and bump. Do not edit the staged DDL.
2. Add one single-file window on `scripts/d1-migration-window-production.mjs` and its reference. Pins and the manifest are formed after the number exists. `--status` writes nothing. `--apply` is one batch.
3. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `--apply` waits for a separate owner GO that names the SQL digest, the operator digest and the reference digest.
4. Before image, scoped to this object: schema version `P`, one `schema_contract` row, the index absent, `film_person_authority` unchanged, and a credit witness (row count and a digest of `film_id, record_id, role, source, source_ordinal, character, source_value`) unchanged. Bookmark with the operator's existing hook. Stop if the before image is not that shape.
5. Readback: version `P+1`, the index SQL equal to the staged DDL, `EXPLAIN QUERY PLAN` of `CREDIT_SELECTION_SQL` showing four seeks on `film_person_credit_record_by_rank`, the marker and the credit witness unchanged. `rows_written` is recorded as reported by D1 or as unknown. It is not a cap and not a billed-row claim. Stop on a partial readback. Do not retry an uncertain apply and do not restore from a backup to make the version match.
6. Rollback of an uncertain apply is a forward repair of the proven state. Reverting the Worker does not drop the index.

## Offline cost and atomicity

On the repository chain at version 78, `CREATE INDEX` alone over 5,000 mixed legacy/tmdb credits of one Film took 82,527 SQLite VM steps and 19 ms on the offline runner, and did not bump `schema_contract` (`tests/film-person-credit-rank-candidate.mjs`). The test only bounds that build below 5,000,000 VM steps. That is an offline sqlite measurement, not a D1 `rows_written` figure and not a production row count. Each index entry is one write per existing `film_person_credit_record` row plus the `sqlite_master` row and the contract update. The real row count is read in the before image. On the Workers Paid baseline that count is a measurement to record. D1 applies the three statements as one batch in the existing operator; the offline batch rolls the version and the index back together when a later statement in the same batch fails. A wrong predecessor or a colliding index name changes nothing on the database that received the batch.

The selection probe with the index does not grow with a sparse cast, a one-rank skew of 200 versus 20,000 rows, or a dense cast that fills both ranks (`tests/canonical-person-credit-reader-mode.mjs` §8). Tests that apply the staged file directly keep doing so until numbering; a numbered file then replaces that load where the test is proving the admitted schema, and the indexed versus unindexed comparison stays.

Offline proof: `tests/film-person-credit-rank-candidate.mjs` and `tests/canonical-person-credit-reader-mode.mjs` §8.
