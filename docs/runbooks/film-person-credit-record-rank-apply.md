# Canonical credit rank index: unnumbered admission candidate (AIR-764)

**Status:** not numbered and not applied. This page is not an apply GO and not a number assignment. A deploy applies nothing. Code rollback does not drop an index that a later apply creates. `person_reader.ready` stays false until this index is live and the other open gates close.

The approved DDL stays [`migrations/staged/film-person-credit-record-rank.sql`](../../migrations/staged/film-person-credit-record-rank.sql): one index, `film_person_credit_record_by_rank`, on `(film_id, role, CASE WHEN source='legacy' THEN 0 ELSE 1 END, source_ordinal, record_id, source)`. No table, row, CHECK, trigger, rank, order or cap changes.

[`scripts/film-person-credit-rank-candidate.mjs`](../../scripts/film-person-credit-rank-candidate.mjs) builds the admission text when called with a predecessor version. The text is one refusing guard (exact predecessor, the no-downgrade trigger, `film_person_credit_record` with `film_id`, `role`, `source`, `source_ordinal` and `record_id`, and no object of any type named `film_person_credit_record_by_rank`), that DDL byte for byte, and one `schema_contract` bump to predecessor+1. It is not a file under `migrations/NNNN_*.sql`. The shared operator `scripts/d1-migration-window-production.mjs` and its reference are not extended until the owner assigns the number: a window that names an unnumbered file would be a second apply path. After numbering, the window is one single-file step in that existing operator, the same shape as `--window v77`.

## Chain at preparation (15 Dec 2026)

Repository head of this package, after #1572 landed on main (`06360571`): numbered chain ends at `0079_person_portrait_source.sql` (version 79). 0079 is the AIR-898 portrait schema and is not this index. This package did not read production D1 and does not reserve the next number. The offline test builds the candidate from `chainHead()` and checks successor = that version + 1. A wrong predecessor is that version minus 1. Numbering waits until the live predecessor is applied and independently accepted and the owner assigns the next number. At that point the Controller re-reads the live predecessor and rebuilds the candidate with it.

## What an assigned apply would do

After the owner assigns number `NNNN` and the predecessor `P` is the live complete version:

1. Rebuild the candidate with `{predecessor: P}` and place it at `migrations/00NN_film_person_credit_record_rank.sql` with the same guard, DDL and bump. Do not edit the staged DDL.
2. Add one single-file window on `scripts/d1-migration-window-production.mjs` and its reference. Pins and the manifest are formed after the number exists. `--status` writes nothing. `--apply` is one batch.
3. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `--apply` waits for a separate owner GO that names the SQL digest, the operator digest and the reference digest.
4. Before image, scoped to this object: schema version `P`, one `schema_contract` row, no object named `film_person_credit_record_by_rank`, `film_person_authority` (`mode`, `cutover`, `generation`) unchanged, and `COUNT(*)` of `film_person_credit_record`. That count is the estimate of index entries. Bookmark with the operator's existing hook. Stop if the before image is not that shape. Do not export or digest the credit rows.
5. Readback: version `P+1`, the index SQL equal to the staged DDL, `EXPLAIN QUERY PLAN` of `CREDIT_SELECTION_SQL` showing four seeks on `film_person_credit_record_by_rank`, and the marker unchanged. Compare the credit count with the before count. A difference is a concurrent legal credit write (an insert or delete that the open marker already allows) only when the index definition and the marker match and the count moved by whole rows; it is not by itself a failed apply, and it is recorded. A partial index, a wrong definition, a marker change, or a count that cannot be read stops the window. What this readback does not observe: `character`, `source_value`, ordinals, or any per-row digest. `rows_written` is recorded as D1 reports it or as unknown. It is not a cap. Build feasibility is that count at the authorized preflight against the one `CREATE INDEX` statement, not a billed-read limit and not the offline 5,000-row profile. Stop on a partial readback. Do not retry an uncertain apply and do not restore from a backup to make the version match.
6. Rollback of an uncertain apply is a forward repair of the proven state. Reverting the Worker does not drop the index.

## Offline cost and atomicity

D1 applies the three statements as one batch in the existing operator. The offline batch rolls the version and the index back together when a later statement in the same batch fails. A wrong predecessor or any object already using the index name changes nothing on the database that received the batch.

The core proof is the guard, the DDL, the rollback and the four-seek plan (`tests/film-person-credit-rank-candidate.mjs`), plus the existing skew measurement in `tests/canonical-person-credit-reader-mode.mjs` §8. A 5,000-row `CREATE INDEX` profile and a dense 20,000-row comparison are performance measurements in `tests/film-person-credit-rank-profile.mjs` (non-functional). They are not a production row count and not a billed-read figure. Each index entry is one write per existing credit row plus the `sqlite_master` row and the contract update. The real count is the preflight count above.

Offline proof: `tests/film-person-credit-rank-candidate.mjs`, `tests/canonical-person-credit-reader-mode.mjs` §8, and the non-functional profile.
