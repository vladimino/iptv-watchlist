# AIR-808 S3.2b: the complete fenced batch of the general Film writers with the search index unit

Date: 6 Dec 2026 (UTC), offline. The real `mutateFilm` and `writeFilmFacts` (`src/canonical-mutations.js`, `src/canonical-film-writers.js`) on the sqlite3-CLI D1 stand-in over the full migration chain (0060 present, owner domain D1-authoritative), at the head of PR [#1295](https://github.com/vladimino/iptv-watchlist/pull/1295). No production read, no D1 or R2 write, no schema apply, no flag, Task or Access change. Reproduce with `node tests/film-search-index-unit-budget.mjs` (one `BUDGET` JSON line per scenario).

## What is measured

The statements one writer call hands to D1 as ONE batch, captured with their SQL and bound parameters: the Film fence, the writer's own statements, the owner-evidence proof, the index unit replacement, the revision bump and the receipt tail. Size comes from `measureStatements` (`src/film-search-index-writer.js`, the S3.1 primitive). Local elapsed time, CPU and heap are reported for transparency only: they come from a local SQLite process, say nothing about D1 latency, and are not asserted. Planning round trips are the read queries before the batch.

## Results

Statements and encoded bytes (SQL text plus bound values) of the batch; planning queries before it. `mutateFilm` adds one alias; `writeFilmFacts` writes one localization source with a receipt.

| Fixture | `mutateFilm` statements / bytes | `writeFilmFacts` statements / bytes | Proof statements | Planning queries (mutate / facts) |
| --- | --- | --- | --- | --- |
| baseline: new Film, no aliases | 13 / 4 319 | 16 / 6 702 | 2 | 14 / 23 |
| 480 accumulated aliases of 100 characters | 253 / 359 663 | 256 / 362 373 | 2 | 14 / 23 |
| 480 accumulated aliases of 300 characters | 268 / 531 298 | 271 / 533 689 | 2 | 14 / 23 |
| 1 000 retired ids, 200 owner rows | 72 / 127 390 | 74 / 129 021 | 60 | 56 / 65 |
| 1 200 owner rows on one Film (more than two keyset pages) | 14 / 4 840 | 16 / 6 456 | 2 | 16 / 25 |
| all of it: 480 aliases of 300 characters, 1 000 retired ids, 200 owner rows | 326 / 654 316 | 328 / 655 565 | 60 | 56 / 65 |

Largest single statement in every scenario: 100 bound parameters (the unit's term inserts), 926 bytes of SQL, 519-byte string, 1 464-byte row, against the provider limits the seam records (100 bound parameters, 100 000 bytes of SQL, 2 000 000 bytes per string or row). Local, not D1: 9 to 156 ms elapsed and 9 to 138 ms CPU per call.

## What the numbers say

- **One driver per cost.** The unit replacement grows with the Film's names only: about 0.5 statements and 0.74 KB per alias at 100 characters, 1.1 KB at 300. The owner-evidence proof grows with the redirect closure only: `1 + ceil(links/30) + ceil(edges/40)` statements (60 for 1 001 links and 1 000 edges), at most 93 and 81 bound parameters per statement; owner rows add no statements, they move the per-chunk counts. The writer's own statements stay under the project cap of 60, which bounds them, not the unit or the proof.
- **Supported edits are not refused.** The evidence is read without the projection-only bounds (16 owner rows, 32 ancestors, depth 8 remain the projection's): chunks of 50 ids and keyset pages of 500 rows, one round trip per redirect level, independent chunks concurrently. A survivor with 1 000 retired ids, 1 200 owner rows or an owner conflict commits; `tests/film-search-index-unit.mjs` exercises 70 retired ids, 20 owner rows, a conflict, a chain deeper than 8, and a redirect added or removed or an owner commit between plan and commit (the whole batch is refused, nothing written).
- **Where the repository's whole-set reference is crossed.** The 950-statement and 1 000 000-byte figures are the repository's own project reference for large batches, not provider limits. Extrapolating the measured slopes, one Film crosses them at roughly 1 300 accumulated aliases of 100 characters or 900 of 300 characters (bytes) and about 1 870 aliases (statements). Nothing refuses at that point; it is where an activation measurement matters.

## What is not claimed

No D1 latency, rows-written or provider batch behaviour is inferred from the local stand-in, and no product ceiling is introduced. The activation obligation is recorded in [film-search.md](../../reference/domain/film-search.md#writer-batch-cost-and-the-activation-measurement-obligation-air-808-s32b): a read-only distribution of aliases, fan-in and owner rows from an authorized source, the complete batch of the heaviest real Films on the provider path the activation plan authorizes, and a material owner decision for any Film that does not fit one batch. This slice does neither.
