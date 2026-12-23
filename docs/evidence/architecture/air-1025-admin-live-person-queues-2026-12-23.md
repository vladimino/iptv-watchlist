# AIR-1025: measurement gate and comparison for the live Admin Person queues

23 December 2026 (UTC). Gate of [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7 and amendment 1 point 6 for slice S3.

**Result: the row and statement limits are met; the time rule of the second switch is not.** The whole overview takes 947 ms against 631 ms for the baseline measured before the first switch (same harness, same run). ADR 0273 section 7 says a slice does not merge over a limit: this needs an owner decision.

## Route cost on a local workerd D1

`node build.mjs && node scripts/air-1025-admin-live-person-workerd.mjs pre=<d3416c6e build> main=<98fe4b57 build>`. Offline, synthetic, production-shaped: the AIR-1024 data (390 members of one director and 40 actors, one of them 395; 241,102 Persons; 4,290 programme People) with a stored source name for seven Persons of eight. Times are a median of three, on this machine; other runs gave 965-980 ms for this overview.

| Route | Before the first switch (`d3416c6e`): statements / rows / ms | `main` (`98fe4b57`) | This change |
| --- | --- | --- | --- |
| Overview | 31 / 162,758 / 631 | 80 / 173,190 / 958 | 97 / 79,322 / 947 |
| Person queue page, `localization-missing` | 31 / 162,758 / 735 | 31 / 162,758 / 640 | 26 / 12,337 / 243 |
| Person queue page, `localization-provisional` | 31 / 162,758 / 684 | 31 / 162,758 / 631 | 23 / 11,866 / 224 |
| Person queue page, `localization-conflict` | 31 / 162,758 / 659 | 31 / 162,758 / 611 | 23 / 11,866 / 223 |
| Person queue page, `external-id-conflict` | 31 / 162,758 / 633 | 31 / 162,758 / 629 | 22 / 11,298 / 176 |
| Person queue search | 31 / 162,758 / 667 | 31 / 162,758 / 659 | 27 / 16,832 / 272 |

Against the limits: under 200 statements everywhere; the overview reads 79 thousand rows (limit 100,000); a queue page or search reads under 20,000 rows and is faster than the baseline. The overview is not slower than `main`, and is slower than the pre-switch baseline by about 0.3 s: the Film half of S2 alone already made it so ([AIR-1024 evidence](air-1024-admin-live-film-queues-2026-12-23.md)). Running the fact batches concurrently did not change the local time.

## Production, read only

`SELECT` only, through the D1 REST API with a guard that refuses anything else; no write.

- Overview: `main` 82 statements, 845,384 rows; this change 94 statements, 71,840 rows.
- Queue pages: at most 28 statements and 14,300 rows. Search (`q=a`): 29 statements, 19,098 rows, which is close to the 20,000 limit.
- Person facts of the whole programme (3,430 People): the changed reader returns the same record for every Person as the reader on `main` (0 differ).
- Film counts are unchanged.

| Person queue | `main` (snapshot roles) | Live (canonical People) |
| --- | --- | --- |
| People | 3,057 | 3,430 |
| `localization-missing` | 98 | 491 |
| `localization-provisional` | 2,932 | 2,912 |
| `localization-conflict` | 1 | 1 |
| `external-id-conflict` | 0 | 0 |

The difference is the population: canonical credits of the mapped programme Films instead of the roles embedded in the programme document. An earlier transition count the same day (before the data moved) found most entries into `localization-missing` were People absent from the snapshot, and 453 of 499 had no stored name at all.

Reading the programme document for the stand-in name is required: without it `localization-missing` and `localization-provisional` would be 2,704 and 708 instead of 500 and 2,912 (ADR 0273 amendment 1 point 5). The card asks that queue routes read no programme document; the ADR is followed.

During the investigation one ad hoc read-only `SELECT` with an unbounded `OR` join exceeded the D1 CPU limit and D1 reported a reset. It was not repeated.
