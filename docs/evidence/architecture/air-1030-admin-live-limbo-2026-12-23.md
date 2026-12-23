# AIR-1030: live Limbo and identity work, measurement gate

**Date:** 2026-12-23. **Gate:** [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7. **Result: not passed** — the identity work list with every lane takes 203 D1 statements over production facts, above the limit of 200 (baseline 183).

## Method

- `node scripts/air-1030-limbo-compare.mjs <baseline dist/server/index.js>`: the routes of both built bundles over the production D1 database through the REST API, with a guard that refuses anything but `SELECT` and `WITH … SELECT`; rows written: 0. No R2 object was read (every object absent). `rows_read` is the provider's own count. Baseline: `main` at `ffa39d46`.
- `node scripts/air-1030-limbo-workerd.mjs <baseline dist/server/index.js>`: local workerd D1, synthetic data, 15 alternating runs.

## Production facts (read only)

| Route | Statements (main → S7) | Rows read (main → S7) | Items or rows (main → S7) |
| --- | --- | --- | --- |
| `/api/admin/limbo` | 154 → 173 | 892,071 → 79,150 | 3,390 → 3,008 items |
| `/api/admin/identity-work?type=film` | 154 → 174 | 892,162 → 79,180 | 25 → 8 rows |
| `/api/admin/identity-work` | 183 → **203** | 898,350 → 85,368 | 25 → 25 rows |

The difference in Film items (390 → 8 metadata items; the 3,000 observation items are the same) is the age of stored metadata, which S7 does not evaluate, as Health since S6.

## Local workerd

| Route | Statements (main → S7) | Rows read (main → S7) | Median time, ms (main → S7) |
| --- | --- | --- | --- |
| `/api/admin/limbo` | 34 → 53 | 147,781 → 10,866 | 654 → 547 |
| `/api/admin/identity-work` | 45 → 66 | 151,892 → 15,006 | 791 → 622 |

Time on the measuring machine is not production time.
