# Canonical Film discovery order: unnumbered schema candidate (AIR-944)

ADR 0257 is Accepted. This page is the offline package only. It assigns no migration number and authorizes no production read or write.

## What is prepared

- Carrier: `migrations/staged/film-discovery-order.sql`. Its executable statements are `FILM_DISCOVERY_ORDER_DDL` in `src/film-discovery-order.js`, byte for byte: five nullable columns on `film` and the expression index `film_discovery_order`.
- Candidate: `scripts/film-discovery-order-candidate.mjs` `buildCandidate({predecessor})`. The caller passes the accepted chain head. The text is a refusing guard (exact version, `schema_contract_no_downgrade`, table `film`, none of the five columns, no index of that name), the carrier, and one monotonic bump to `predecessor + 1`. It uses no bound parameters. It is not written under `migrations/`.
- Proof: `tests/film-discovery-order-candidate.mjs` on a populated chain at version 76. Existing film rows and every other object definition stay. New columns are NULL. A wrong version, a partial column, a same-named index and a second apply abort. A batch that fails inside the transaction leaves version 76. `decideOutcome` stops on an unreadable readback, a partial landing and a changed row digest.

## Number

0077 is assigned to AIR-946. This package does not reserve 0078 or any later number. Numbered admission happens after the 0077 apply is accepted and the owner assigns the actual next number. The candidate is then regenerated with that predecessor and pinned. If the chain head has moved, the guard, the bump and this page are re-pinned before review.

## Apply envelope (not authorized)

Class: compatible additive. The batch adds nullable columns and one expression index. It updates no film row, no marker, no flag and no Task. Code before and after the apply stays compatible: absent columns are `film_discovery_schema`, a partial set fails closed, and a ready schema serves the indexed keyset. A code rollback does not drop the columns or the index.

Index build, measured offline on the version-76 chain (SQLite VM steps of `CREATE INDEX` after the columns exist): 19,776 steps at 400 films and 78,576 steps at 1,600 films, about 49 steps per row. The last published aggregate used for planning is 14,779 films (Catalog Enrichment evidence, 6 Dec 2026). At that slope the build is on the order of 7×10^5 VM steps, one statement in the same batch as the column adds. That is not a table rewrite. No new census is required for this envelope. Re-measure on the admitted predecessor if the film count used at apply is materially larger.

The shared operator is not extended with a window for this candidate. At admission the numbered file uses the same batch, fresh read, atomic guard and stop-on-unknown-readback shape as the later single-file windows (`--window` of `scripts/d1-migration-window-production.mjs`). Until then there is no apply command.

Serving code does not read a schema version as a floor for these columns. Discovery, TMDB, predictions, flags, Tasks and Access stay unchanged.

## Stop

Stop if the predecessor is not the accepted chain head, the guard would refuse, the readback is missing or partial, or any film row digest changes. Do not retry. Remediation of a partial schema is a separate owner decision. There is no destructive rollback.
