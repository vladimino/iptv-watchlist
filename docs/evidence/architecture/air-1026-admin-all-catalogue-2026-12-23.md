# AIR-1026: measurement gate and readback for the all-catalogue Admin queues

23 December 2026 (UTC). Gate of [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7 for slice S4.

**Result: passed.** At most 62 statements per request (limit 200); the all-catalogue overview reads 404 thousand rows in production (limit 1,000,000); a queue page reads at most 18,148 rows (limit 20,000).

## Local workerd D1

`node build.mjs && node scripts/air-1026-admin-all-catalogue-workerd.mjs <build of main 06f6fb77>`. Offline, synthetic, production-shaped: the AIR-1025 data (390 programme members, 15,994 Films, 241,102 Persons, a source name for seven of eight) plus Film search index rows. Median of three on this machine.

| Route | Statements | Rows | ms |
| --- | --- | --- | --- |
| All-catalogue overview | 12 | 370,126 | 186 |
| All-catalogue Film queue page (seven queues, first and second) | 60 | 11,605 | 490-591 |
| All-catalogue Person queue page (four queues, first and second) | 18-21 | 8,452 | 142-244 |
| All-catalogue Film search in a queue | 41-47 | 2,112 | 348 |
| Programme overview, `main` / this change | 97 / 97 | 79,334 / 79,334 | 1,542 / 1,614 |
| Programme Film queue page | 52 / 52 | 10,455 / 10,455 | 585 / 560 |
| Programme Person queue page | 26 / 26 | 12,345 / 12,345 | 411 / 369 |
| Programme Person queue search | 27 / 27 | 16,840 / 16,840 | 498 / 382 |

The default view reads the same statements and rows as `main`. Times are a loaded machine's and compare only within the run.

## Production, read only

`node scripts/air-1026-catalogue-readback.mjs` (`SELECT` only; 0 rows written). Time over the HTTP API is not Worker time and was not measured.

- Overview: 12 statements, 404,240 rows; 15,997 Films, 239,872 People.
- Film queue pages: 62 statements. A whole walk of `metadata-missing` took 36 pages, at most 18,148 rows each, 14,302 on average.
- Person queue pages at six places of the key space: 18-21 statements, 5,622-8,280 rows. Search: Film 41 statements / 2,414 rows, Person 35 / 5,269 (the Person search index is open).
- 239,872 People in batches of 500 are 480 requests for a queue with no row.

| Film queue | Overview count | Walk of the lists |
| --- | --- | --- |
| `identity-unresolved` | 13,730 | 13,730 |
| `metadata-missing` | 453 | 451 |
| `metadata-failed` | 0 (state for 15,997) | 0 |
| `external-id-conflict` | 0 | 0 |
| `localization-missing` | not counted | 1,367 |
| `localization-provisional` | not counted | 14,237 |
| `localization-conflict` | not counted | 0 |

The `metadata-missing` difference is concurrent production writing: the overview ran before the walk, `film_metadata` was being written (19 rows updated in the half hour before the check), and the same count query run again after the walk answered 451.

The margin of a Film page under the row limit is about 9 percent: facts that add rows per Film (aliases, claims) move it.
