# AIR-1030: live Limbo and identity work, measurement gate

**Date:** 2026-12-23. **Gate:** [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7. **Result: passed** — the identity work list with every lane takes 166 D1 statements over production facts (limit 200, `main` 183), and every route is within its row limit.

The first measurement of S7 on the same day did not pass: 203 statements (`main` 183 to 187). 38 of them read the shows of the 3,000 observations 80 keys at a time; `readObservationIndex` now reads them by one statement that takes the keys as one JSON parameter. The only callers of that read without one key are Limbo and identity work; the observation recovery read passes one key and runs one show statement as before.

## Method

- `node scripts/air-1030-limbo-compare.mjs <baseline dist/server/index.js>`: the routes of both built bundles over the production D1 database through the REST API, with a guard that refuses anything but `SELECT` and `WITH … SELECT`; rows written: 0. No R2 object was read (every object absent). `rows_read` is the provider's own count. Baseline: `main` at `fa3fbf7e`.
- `node scripts/air-1030-limbo-workerd.mjs <baseline dist/server/index.js>`: local workerd D1, synthetic data, 15 alternating runs.

## Production facts (read only)

| Route | Statements (main → S7) | Rows read (main → S7) | Items or rows (main → S7) |
| --- | --- | --- | --- |
| `/api/admin/limbo` | 155 → 138 | 892,071 → 82,150 | 3,390 → 3,008 items |
| `/api/admin/identity-work?type=film` | 155 → 141 | 892,162 → 82,180 | 25 → 8 rows |
| `/api/admin/identity-work` | 183 → 166 | 898,350 → 88,368 | 25 → 25 rows |

The difference in Film items (390 → 8 metadata items; the 3,000 observation items are the same) is the age of stored metadata, which S7 does not evaluate, as Health since S6. All 8 remaining Film items have a title and a canonical identity.

## Local workerd

| Route | Statements (main → S7) | Rows read (main → S7) | Median time, ms (main → S7) |
| --- | --- | --- | --- |
| `/api/admin/limbo` | 34 → 53 | 147,781 → 10,866 | 478 → 417 |
| `/api/admin/identity-work` | 45 → 66 | 151,892 → 15,006 | 537 → 447 |

The synthetic world has no Discovery observations, so its statement counts do not show the reduction above. Time on the measuring machine is not production time.
