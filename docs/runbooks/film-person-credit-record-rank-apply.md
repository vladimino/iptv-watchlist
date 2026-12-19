# Canonical credit rank index, migration 0080: applied (AIR-764)

**Status:** applied to production D1 `iptv` on 15 Dec 2026. Receipt: [0080 apply](../evidence/d1-migration/air-764-0080-apply-2026-12-15.md). An independent readback at 15:40 Madrid (14:40 UTC) confirms schema 80, the exact index, four covering seeks, the marker and the pinned cohort. It read 206932 credits, 1085 more than the 15:01 receipt; that later count is not a change inside the apply, and its provenance was not established separately. The readback wrote nothing (`rows_written` 0). The owner assigned **0080** on 15 Dec 2026. Predecessor was a complete version 79. A deploy does not re-apply it. Code rollback does not drop the index. Applying the index did not flip `canonical_person_authority`. Current Person reader readiness is the O3 registry in [the reconciliation runbook](canonical-person-reconciliation.md).

The approved DDL stays [`migrations/staged/film-person-credit-record-rank.sql`](../../migrations/staged/film-person-credit-record-rank.sql): one index, `film_person_credit_record_by_rank`, on `(film_id, role, CASE WHEN source='legacy' THEN 0 ELSE 1 END, source_ordinal, record_id, source)`. No table, row, CHECK, trigger, rank, order or cap changes.

[`migrations/0080_film_person_credit_record_rank.sql`](../../migrations/0080_film_person_credit_record_rank.sql) is that admission: the guard requires complete version 79, the no-downgrade trigger, those five columns, and no object of any type named `film_person_credit_record_by_rank`; then the staged DDL byte for byte; then the contract becomes 80. [`scripts/film-person-credit-rank-candidate.mjs`](../../scripts/film-person-credit-rank-candidate.mjs) still builds the same text for predecessor 79, so a later chain head does not rewrite 0080.

The shared operator window is `--window v79` (`scripts/d1-migration-window-production.mjs`, reference `scripts/d1-migration-window-v79-reference.json`). `--status` writes nothing. `--apply` is one batch and waits for a separate owner GO. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`.

## Readback

1. Before image: schema version 79, no object named `film_person_credit_record_by_rank`, `film_person_authority` (`mode`, `cutover`, `generation`), and `COUNT(*)` of `film_person_credit_record`. That count estimates index entries. It is not billed `rows_written`. Bookmark with the operator's existing hook. Do not export credit rows.
2. Readback is one classified post-state. Version 80, the index SQL equal to the staged DDL, the chain fingerprint, and four seeks of `CREDIT_SELECTION_SQL` on `film_person_credit_record_by_rank` mean the batch landed. A credit-count difference is then committed and not accepted (`credit_count_unexplained`): matching marker and DDL do not prove a legal write. A marker change or a film-cohort change at the pinned rowid ceiling is `landed_invariant_failed`, also committed and not accepted. An unreadable or partial landing is `write_uncertain` (`writes` null). A positively verified version 79 with the index absent is not landed. No retry, no restore, no producer pause.
3. `rows_written` is recorded as D1 reports it or as unknown. Build feasibility uses the authorized preflight count and the provider's index-build limits. The offline 5,000-row profile is not that count.
4. Rollback of an uncertain apply is a forward repair of the proven state. Reverting the Worker does not drop the index.

## Command

`--status` writes nothing. `--apply` is one batch and waits for a separate owner GO that names the digests below. Target `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`).

```
node scripts/d1-migration-window-production.mjs --target iptv --window v79 --apply --through 80 --start 79 --confirm apply --manifest-sha256 <v79 manifest digest> --operator-sha256 <operator digest>
```

The manifest digest is `v79ManifestSha256()` (the pinned 0080 blob `1e8f25882e5790cc8b27b90633ff9992a6b7b2fe`, SHA-256 `5587a313c0358d83e649f58a724db09793dd732830194fef2c2ac1f8cdfc0c6a`, plus the v79 reference digest). The operator digest is the SHA-256 of `scripts/d1-migration-window-production.mjs`. Recompute both on the exact delivered HEAD; do not copy them from an older commit. The operator records a bookmark immediately before the batch and re-reads the pinned film ceiling, the marker and the credit count before it sends.

## Offline cost and atomicity

D1 applies the three statements as one batch in the existing operator. The offline batch rolls the version and the index back together when a later statement in the same batch fails. A wrong predecessor or any object already using the index name changes nothing on the database that received the batch.

The core proof is the guard, the DDL, the rollback and the four-seek plan (`tests/film-person-credit-rank-candidate.mjs` and `tests/d1-migration-window-v79.mjs`), plus the skew measurement in `tests/canonical-person-credit-reader-mode.mjs` §8. One offline run of `tests/film-person-credit-rank-profile.mjs` measured 82,527 SQLite VM steps for `CREATE INDEX` on 5,000 mixed credits, and 14,485 VM steps for the dense selection at both 200 and 20,000 rows. That profile is non-functional. It is not a production row count and not billed `rows_written`. The real count is the preflight count above.

Offline proof: `tests/film-person-credit-rank-candidate.mjs`, `tests/canonical-person-credit-reader-mode.mjs` §8, and the non-functional profile.
