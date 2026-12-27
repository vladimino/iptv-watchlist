# AIR-946: by-film availability guard evaluated once per identity capture (2026-12-27)

Offline measurement, no production operation. `rows_read` reported by a disposable local workerd D1 (Miniflare) with the synthetic production-shaped fixture of `scripts/air-855-enrichment-availability-workerd.mjs` (15,400 Films, five stored generations of 19,200 rows, no `sqlite_stat1`). Before: `src/availability-reader.js` at `40d17a73c`. About one Film in 17 of the first 300 picked had its Letterboxd claim set conflicting, so that both complete and incomplete Films are compared.

## Cause

One identity capture serves a resolver chunk of several Films, and its guard payload holds the keys of the whole chunk. The by-film statement bound that same payload once per requested Film and re-ran the whole guard each time.

## Result

| Films asked | by-film statement rows, before | after | whole read rows, before | after | bound bytes, before | after |
|---|---|---|---|---|---|---|
| 1 | 57 | 57 | 150 | 150 | 464 | 464 |
| 12 | 5,222 | 723 | 6,139 | 1,640 | 41,072 | 4,277 |
| 25 | 11,299 | 1,484 | 13,196 | 3,381 | 89,199 | 8,885 |
| 50 | 22,607 | 2,966 | 26,390 | 6,749 | 178,908 | 17,831 |
| 100 | 45,169 | 5,886 | 52,723 | 13,440 | 357,824 | 35,631 |

(`perFilmMax` 1, the Catalog Enrichment priority read; the default cap differs by under 30 rows.) The statement count is unchanged. The answers (status, marker, Films, coverage, reasons, shows, availability, token, caps) were identical in all 12 comparisons of 1, 12, 16, 25, 50 and 100 Films with both caps.

## Limits

The fixture's rows-per-Film is not production's, so the production effect is not measured here: read it from D1 query insights for the statement starting `WITH RECURSIVE roots` after the deploy. The two scans of each Film's show rows (the capped rows and the totals) are a few percent of the statement and are unchanged.
