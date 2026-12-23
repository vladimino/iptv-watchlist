# AIR-1027: cost of the title review point read (ADR 0273 slice S5)

**Date:** 23 December 2026. **Kind:** local workerd D1 (Miniflare) with synthetic, production-shaped data; production sizes read with `SELECT` only. No production write.

## Method

`node scripts/air-1027-review-workerd.mjs <branch bundle> <baseline bundle>`: the built Worker answers `GET /api/admin/film-id/<id>` and `POST /api/admin/films/<id>/title-review`, and a wrapper counts its D1 statements and `rows_read`. The baseline is `main` at `ccb803e`, whose card review and POST load the programme snapshot. Node 22, three runs.

## Production sizes read on 23 December 2026

| Measure | Value |
| --- | --- |
| Current run members | 390, all Letterboxd keys, none unmapped, no Film with two members |
| Members whose canonical `film.id` differs from `film:<key>` | 28 |
| `film` rows / `film_external_id` rows (maximum per Film) | 15,994 / 18,674 (4) |
| `film_alias` `title` rows (maximum alias rows per Film) | 11,183 (43) |
| `film_alias` `title` rows by source | letterboxd 10,864, epg 240, programme 76, owner 3 |
| Stored owner Film reviews | 3 rows, 13,973 bytes |

The synthetic data holds 390 members of 16,000 Films, 40,000 Persons, 41 credits per member and a measured Film with 43 alias rows; six title writes grow its stored review.

## Results

| Request | Statements (branch / baseline) | `rows_read` (branch / baseline) | Median ms (branch / baseline) |
| --- | --- | --- | --- |
| Film card with review, first request | 70 / 62 | 2,792 / 3,436 | 1,091 / 1,272 |
| Film card with review, warm | 70 / 62 | 2,792 / 3,436 | 133 / 161 |
| Title review POST (six per run) | 104 / 93 | 7,838 to 9,283 / 8,468 to 9,912 | 156 / 182 |
| Film card after the writes | 70 / 62 | 2,795 / 3,438 | 104 / 146 |

The review record alone, measured from the source over the same database: the owner review load is 6 statements and 1,028 rows, the member point read 22 statements and 190 rows. Together 28 statements and 1,218 rows, under the 2,000-row limit of ADR 0273 section 7. The whole card stays under 200 statements; its rows above 2,000 are the Film detail verdict around the record, which this slice does not change.

## Reading

- Rows are below the baseline on every request; statements are above it by 8 to 11 and far under 200.
- Local medians are not above the baseline. They are not production time, and the runs vary by up to 100 ms.
- 1,023 of the owner review load's rows are one `sqlite_master` existence check in the existing owner review reader. The POST runs it seven times, in the baseline too. It is not changed here.

## Title option differences (ADR 0273 section 6)

Measured read-only on the current published run by an independent reviewer, not by the author of the change.

| Difference from the previous record | Count |
| --- | --- |
| Members of the current run | 390 |
| Films with a built-in dictionary alias / of those, with an alias stored nowhere (no longer offered) | 21 / 15 |
| API `alias` mode: Cyrillic programme alias strings no longer accepted (`titleRu` excluded; includes non-Russian strings) | 1,127 strings across 353 Films |
| Films whose EPG title differs from both `titleRu` and the original title (no longer offered) | 101 |

Manual entry accepts any text, so each of these titles can still be typed.

## Reading of the section 7 row limit

The ADR 0273 section 7 limit of 2,000 rows for one record or card review is read as applying to the review record (1,218 rows above), not to the whole card or POST, whose other rows belong to the unchanged Film detail and write paths.

## Not measured

Production latency. The request table above was measured before `main` with [AIR-1024](air-1024-admin-live-film-queues-2026-12-23.md) was merged into the branch and was not repeated.
