# Canonical Person portrait source: unnumbered admission candidate (AIR-898)

**Status:** not numbered and not applied. This page is not an apply GO and not a number assignment. A deploy applies nothing. Code rollback does not drop a table that a later apply creates.

The carrier stays [`migrations/staged/person-portrait-source.sql`](../../migrations/staged/person-portrait-source.sql): empty STRICT `person_portrait_source`, index `person_portrait_source_by_person`, and six triggers (marker insert, marker update, marker delete, membership insert, membership update, immutability of `(record_id, source)`). No backfill and no change to an existing row, marker or control row.

[`scripts/person-portrait-source-candidate.mjs`](../../scripts/person-portrait-source-candidate.mjs) builds the admission text when called with a predecessor version. The text is one refusing guard (the table, the index and the six trigger names must all be absent), that carrier byte for byte, and one `schema_contract` bump to predecessor+1. It is not a file under `migrations/NNNN_*.sql`. The shared operator `scripts/d1-migration-window-production.mjs` is not extended until the owner assigns the number: a window that names an unnumbered file would be a second apply path.

## Chain at preparation (15 Dec 2026)

Repository head of this package: numbered chain ends at `0078_film_discovery_order.sql` (version 78, AIR-944, in the repository and not treated here as a live apply). No open pull request adds another numbered migration file. `migrations/staged/catalog-enrichment-episode.sql` (AIR-737, PR #1228) stays staged and unnumbered. **The live schema version was not read for this package.** At numbering, the Person Controller re-reads the live predecessor, the applied objects and any migration that landed after 0078, and the candidate is rebuilt with that predecessor. If the head is no longer 78, version 79 in the offline test is only the test successor of 78, not a reserved number.

## What an assigned apply would do

After the owner assigns number `NNNN` and the predecessor `P` is the live complete version:

1. Rebuild the candidate with `{predecessor: P}` and place it at `migrations/00NN_person_portrait_source.sql` with the same guard, carrier and bump. Do not edit the staged carrier's DDL.
2. Add one single-file window on `scripts/d1-migration-window-production.mjs` in the shape of `--window v77` (0078): pins of the SQL file, operator and reference; `--status` writes nothing; `--apply` is one batch.
3. Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `--status` is the authorized read. `--apply` waits for a separate owner GO that names this SQL digest, the operator digest, the reference digest and the tree.
4. Before image: schema version `P`, one `schema_contract` row, `person_portrait_source` absent, Film/Person marker and a counted witness (`film` rowid ceiling, the same shape as the v77 window) unchanged. Bookmark per the operator's existing `readBookmark` hook.
5. Readback: version `P+1`, empty table, index and six triggers present, chain fingerprint matches the new reference, marker and witness unchanged, `rows_written` reported or recorded as unknown. Stop on a partial readback. Do not retry an uncertain apply and do not restore from a backup to make the version match.
6. Rollback of an uncertain apply is a forward repair of the proven state. Reverting the Worker does not drop the table.

Until that apply, absence of the table remains the inert state: the portrait writer fails closed, the canonical reader reports the portrait absent, and merge/split copy nothing.

Offline proof: `tests/person-portrait-source-candidate.mjs` (guard, empty table, six triggers, marker/membership/immutability, repeat and conflicting-object refusal, reader compatibility, full chain) and `tests/person-portrait.mjs` (the carrier's writer and reader behaviour).
