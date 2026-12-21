# AIR-808 S3.2b: the complete fenced batch of the general Film writers with the search index unit

Date: 6 Dec 2026 (UTC), offline. The real `mutateFilm` and `writeFilmFacts` (`src/canonical-mutations.js`, `src/canonical-film-writers.js`) on the sqlite3-CLI D1 stand-in over the full migration chain (0060 present, owner domain D1-authoritative), at the head of PR [#1295](https://github.com/vladimino/iptv-watchlist/pull/1295). No production read, no D1 or R2 write, no schema apply, no flag, Task or Access change. Reproduce with `node tests/film-search-index-unit-budget.mjs` (one `BUDGET` JSON line per scenario).

## What is measured

The statements one writer call hands to D1 as ONE batch, captured with their SQL and bound parameters: the Film fence, the writer's own statements, the owner-evidence proof, the index unit replacement, the revision bump and the receipt tail. Size comes from `measureStatements` (`src/film-search-index-writer.js`, the S3.1 primitive). Local elapsed time, CPU and heap are reported for transparency only: they come from a local SQLite process, say nothing about D1 latency, and are not asserted. Planning round trips are the read queries before the batch.

## Results

Statements and encoded bytes (SQL text plus bound values) of the batch; planning queries before it. `mutateFilm` adds one alias; `writeFilmFacts` writes one localization source. **Both run through `receiptedWrite` with a real pending `receiptMark`, so every figure includes the actual receipt tail (S3.2c correction: the first S3.2b figures were calculated for the tail, not measured; the heavy-with-tail 328 / 330 statements and 655 203 / 656 452 bytes are now measured).**

| Fixture | `mutateFilm` statements / bytes | `writeFilmFacts` statements / bytes | Proof statements | Planning queries (mutate / facts) |
| --- | --- | --- | --- | --- |
| baseline: new Film, no aliases | 15 / 5 206 | 18 / 7 589 | 2 | 15 / 24 |
| 480 accumulated aliases of 100 characters | 255 / 360 550 | 258 / 363 260 | 2 | 15 / 24 |
| 480 accumulated aliases of 300 characters | 270 / 532 185 | 273 / 534 576 | 2 | 15 / 24 |
| 1 000 retired ids, 200 owner rows | 74 / 128 277 | 76 / 129 908 | 60 | 57 / 66 |
| 1 200 owner rows on one Film (more than two keyset pages) | 16 / 5 727 | 18 / 7 343 | 2 | 17 / 26 |
| all of it: 480 aliases of 300 characters, 1 000 retired ids, 200 owner rows | 328 / 655 203 | 330 / 656 452 | 60 | 57 / 66 |

Largest single statement in every scenario: 100 bound parameters (the unit's term inserts), 926 bytes of SQL, 519-byte string, 1 464-byte row, against the provider limits the seam records (100 bound parameters, 100 000 bytes of SQL, 2 000 000 bytes per string or row). Local, not D1: 13 to 174 ms elapsed and 8 to 169 ms CPU per call.

## What the numbers say

- **One driver per cost.** The unit replacement grows with the Film's names only: about 0.5 statements and 0.74 KB per alias at 100 characters, 1.1 KB at 300. The owner-evidence proof grows with the redirect closure only: `1 + ceil(links/30) + ceil(edges/40)` statements (60 for 1 001 links and 1 000 edges), at most 93 and 81 bound parameters per statement; owner rows add no statements, they move the per-chunk counts. The writer's own statements stay under the project cap of 60, which bounds them, not the unit or the proof.
- **Supported edits are not refused.** The evidence is read without the projection-only bounds (16 owner rows, 32 ancestors, depth 8 remain the projection's): chunks of 50 ids and keyset pages of 500 rows, one round trip per redirect level, independent chunks concurrently. A survivor with 1 000 retired ids, 1 200 owner rows or an owner conflict commits; `tests/film-search-index-unit.mjs` exercises 70 retired ids, 20 owner rows, a conflict, a chain deeper than 8, and a redirect added or removed or an owner commit between plan and commit (the whole batch is refused, nothing written).
- **Where the repository's whole-set reference is crossed.** The 950-statement and 1 000 000-byte figures are the repository's own project reference for large batches, not provider limits. Extrapolating the measured slopes, one Film crosses them at roughly 1 300 accumulated aliases of 100 characters or 900 of 300 characters (bytes) and about 1 870 aliases (statements). Nothing refuses at that point; it is where an activation measurement matters.

## S3.2c: the two localization writers (6 December 2026)

Same harness, same fixtures, real pending receipts. `recordLocalizationSources` writes one source with the **unbounded** owner evidence (the same proof as the general writers); `writeFilmLocalizationProjection` writes one source and the projected row with its **bounded** owner token and the proof of that token (projection-only bounds: 16 owner rows, 32 ancestors, depth 8). Statements / encoded bytes:

| Fixture | `recordLocalizationSources` | `writeFilmLocalizationProjection` |
| --- | --- | --- |
| baseline | 14 / 5 882 | 17 / 7 759 |
| 480 accumulated aliases of 100 characters | 254 / 361 515 | 257 / 363 108 |
| 480 accumulated aliases of 300 characters | 269 / 533 153 | 271 / 535 686 |
| 1 000 retired ids, 200 owner rows | 72 / 128 141 | not measured (beyond the projection's own bounds) |
| 1 200 owner rows on one Film | 14 / 5 588 | not measured (beyond the projection's own bounds) |
| all of it: 480 aliases of 300 characters, 1 000 retired ids, 200 owner rows | 326 / 655 053 | not measured (beyond the projection's own bounds) |
| bounded maximum: 480 aliases of 300 characters, 30 retired ids, 16 owner rows | 270 / 536 263 | 288 / 546 175 |

Every statement stays inside the provider limits (at most 100 bound parameters, 1 105 bytes of SQL), the marker predicate is present in every batch, and the unit is the same shared unit: it grows with the names only. The projection is not measured beyond its bounds; those bounds are unchanged by S3.2c, and no claim is made about a projection over a larger closure. No new runtime ceiling and no production measurement (the activation obligation in `docs/reference/domain/film-search.md` stands).

## What is not claimed

No D1 latency, rows-written or provider batch behaviour is inferred from the local stand-in, and no product ceiling is introduced. The activation obligation is recorded in [film-search.md](../../reference/domain/film-search.md#writer-batch-cost-and-the-activation-measurement-obligation-air-808-s32b): a read-only distribution of aliases, fan-in and owner rows from an authorized source, the complete batch of the heaviest real Films on the provider path the activation plan authorizes, and a material owner decision for any Film that does not fit one batch. This slice does neither.
