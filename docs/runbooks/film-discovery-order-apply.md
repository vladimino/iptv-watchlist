# Canonical Film discovery order: unnumbered schema candidate (AIR-944)

ADR 0257 is Accepted. This page is the offline package only. It assigns no migration number and authorizes no production read or write.

## What is prepared

- Carrier: `migrations/staged/film-discovery-order.sql`. Its executable statements are `FILM_DISCOVERY_ORDER_DDL` in `src/film-discovery-order.js`, byte for byte: five nullable columns on `film` and the expression index `film_discovery_order`.
- Candidate: `scripts/film-discovery-order-candidate.mjs` `buildCandidate({predecessor})`. The caller passes the accepted chain head. The text is a refusing guard (exact version, `schema_contract_no_downgrade`, table `film`, none of the five columns, no index of that name), the carrier, and one monotonic bump to `predecessor + 1`. It uses no bound parameters. It is not written under `migrations/`.
- Proof: `tests/film-discovery-order-candidate.mjs` on the accepted chain head (version 77 after migration 0077). The apply is one `d1Standin` batch, the same transaction shape D1 uses, with no bound parameters. Readback compares every pre-existing `film` column on the rows that existed before the batch, all five new values (NULL), the column text and nullability inside `film`'s definition, and the index SQL against the carrier. Other `sqlite_master` definitions stay. A missing row digest, an unreadable readback, a different CHECK, a NOT NULL column, a different index expression and a changed pre-existing column are gaps. A film inserted after the batch is a concurrent insert: the earlier rows still match and it is not treated as an apply rewrite. A wrong version, a partial column, a same-named index and a second apply abort. A statement that fails inside the batch leaves the predecessor untouched. While no numbered file contains the index, the test builds the candidate from the chain head. When a numbered file is admitted, the same test checks that file for the carrier bytes, the predecessor guard and the absence of bound parameters.

## Number

Migration 0077 is applied (AIR-946, the Catalog Enrichment repair index). This package does not reserve the next number. Numbered admission happens when the owner assigns that number. The candidate is then regenerated with the chain head at that time, pinned, and wired as one `--window` of `scripts/d1-migration-window-production.mjs`. If the chain head moves before that assignment, the guard, the bump and this page are re-pinned before review.

## Apply envelope (not authorized)

Class: compatible additive. The batch adds nullable columns and one expression index. It updates no film row, no marker, no flag and no Task. Code before and after the apply stays compatible: absent columns are `film_discovery_schema`, a partial set fails closed, and a ready schema serves the indexed keyset. A code rollback does not drop the columns or the index.

Measured offline on the version-77 chain, SQLite VM steps of each carrier statement, films inserted before the DDL:

| Statement | 200 films | 800 films |
| --- | ---: | ---: |
| each `ALTER TABLE ... ADD COLUMN` (five, including four CHECKs) | 3,586 | 3,586 |
| `CREATE INDEX film_discovery_order` | 9,976 | 39,376 |

The five `ALTER`s did not grow with the row count in this range, so the CHECK validation did not add a per-row term to the VM-step counter here. The index grew by about 49 steps per row. The last published film aggregate used for planning is 14,779 films (Catalog Enrichment evidence, 6 Dec 2026). At that slope the index is on the order of 7×10^5 VM steps and the five alters stay in the low tens of thousands if they remain flat. One D1 batch, no bound parameters. No new census. Re-measure on the admitted predecessor if the film count used at apply is materially larger.

The shared operator is not extended with a window for this unnumbered candidate. At admission the numbered file uses that operator's batch, fresh read, atomic guard and stop-on-unknown-readback. Until then there is no apply command.

Serving code does not read a schema version as a floor for these columns. Discovery, TMDB, predictions, flags, Tasks and Access stay unchanged.

## Stop

Stop if the predecessor is not the accepted chain head, the guard would refuse, the readback is missing, or a pre-existing film column or the column/index definition does not match. A new film row by itself is not that failure. Do not retry. Remediation of a partial schema is a separate owner decision. There is no destructive rollback.
