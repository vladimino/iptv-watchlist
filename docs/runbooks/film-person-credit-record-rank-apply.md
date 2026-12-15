# Canonical credit rank index, migration 0080: numbered, not applied (AIR-764)

**Status:** numbered and not applied. The owner assigned **0080** on 15 Dec 2026. Predecessor is a complete version 79. This page is not an apply GO. A deploy applies nothing. Code rollback does not drop the index. `person_reader.ready` stays false until this index is applied and the other open gates close.

The approved DDL stays [`migrations/staged/film-person-credit-record-rank.sql`](../../migrations/staged/film-person-credit-record-rank.sql): one index, `film_person_credit_record_by_rank`, on `(film_id, role, CASE WHEN source='legacy' THEN 0 ELSE 1 END, source_ordinal, record_id, source)`. No table, row, CHECK, trigger, rank, order or cap changes.

[`migrations/0080_film_person_credit_record_rank.sql`](../../migrations/0080_film_person_credit_record_rank.sql) is that admission: the guard requires complete version 79, the no-downgrade trigger, those five columns, and no object of any type named `film_person_credit_record_by_rank`; then the staged DDL byte for byte; then the contract becomes 80. [`scripts/film-person-credit-rank-candidate.mjs`](../../scripts/film-person-credit-rank-candidate.mjs) still builds the same text for predecessor 79, so a later chain head does not rewrite 0080.

The shared operator window is `--window v79` (`scripts/d1-migration-window-production.mjs`, reference `scripts/d1-migration-window-v79-reference.json`). `--status` writes nothing. `--apply` is one batch and waits for a separate owner GO. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`.

## Readback

1. Before image: schema version 79, no object named `film_person_credit_record_by_rank`, `film_person_authority` (`mode`, `cutover`, `generation`), and `COUNT(*)` of `film_person_credit_record`. That count estimates index entries. It is not billed `rows_written`. Bookmark with the operator's existing hook. Do not export credit rows.
2. Readback: version 80, the index SQL equal to the staged DDL, four seeks on `film_person_credit_record_by_rank`, the marker unchanged, and the credit count. A count difference is unexplained and concurrent-compatible. Matching marker and DDL do not prove the difference was a legal write, and the operator stops (`credit_count_unexplained`) without retry and without a restore. A marker change or a film-cohort change at the pinned rowid ceiling is `landed_invariant_failed`. A partial index, a wrong definition, or an unreadable count is `write_uncertain`. No producer pause.
3. `rows_written` is recorded as D1 reports it or as unknown. Build feasibility uses the authorized preflight count and the provider's index-build limits. The offline 5,000-row profile is not that count.
4. Rollback of an uncertain apply is a forward repair. Reverting the Worker does not drop the index.
6. Rollback of an uncertain apply is a forward repair of the proven state. Reverting the Worker does not drop the index.

## Offline cost and atomicity

D1 applies the three statements as one batch in the existing operator. The offline batch rolls the version and the index back together when a later statement in the same batch fails. A wrong predecessor or any object already using the index name changes nothing on the database that received the batch.

The core proof is the guard, the DDL, the rollback and the four-seek plan (`tests/film-person-credit-rank-candidate.mjs` and `tests/d1-migration-window-v79.mjs`), plus the skew measurement in `tests/canonical-person-credit-reader-mode.mjs` §8. One offline run of `tests/film-person-credit-rank-profile.mjs` measured 82,527 SQLite VM steps for `CREATE INDEX` on 5,000 mixed credits, and 14,485 VM steps for the dense selection at both 200 and 20,000 rows. That profile is non-functional. It is not a production row count and not billed `rows_written`. The real count is the preflight count above.

Offline proof: `tests/film-person-credit-rank-candidate.mjs`, `tests/canonical-person-credit-reader-mode.mjs` §8, and the non-functional profile.
