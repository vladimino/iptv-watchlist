# AIR-1181: rows read of `/api/admin/settings` with and without the attention index

Local scratch D1 (Miniflare, `wrangler` 4.152.0), 26 December 2026. No production access. The data is synthetic.

## Data

The numbered migrations 0001 to 0110; 20,000 Films; 80,000 `catalog_enrichment_state` rows (film, core, credits, localization per Film); 2,252 attention rows; 16,357 due or deferred part rows; an active control. The pending inbox was emptied. The Events, provenance history, tick and receipt tables were empty, so their reads are **not** measured here.

## Rows read (D1 `meta.rows_read`)

| Read | Without index | With index |
| --- | --- | --- |
| Attention rows (51 listed) | 82,252 | 51 |
| Due count | 80,000 | 5,001 (capped) |
| `GET /api/admin/settings`, all statements | 162,410 | 5,210 |
| `GET /api/admin/settings?view=attention` | 0 (`index_missing`) | 199 |

## Query plans

| Statement | Without index | With index |
| --- | --- | --- |
| Attention | `SCAN catalog_enrichment_state`, `USE TEMP B-TREE FOR ORDER BY` | `SCAN catalog_enrichment_state USING INDEX catalog_enrichment_state_attention` (stops at the limit) |
| Due count | `SCAN catalog_enrichment_state`, temp b-tree for `DISTINCT` | `SCAN catalog_enrichment_state USING INDEX catalog_enrichment_state_runnable` inside a 5,001-row limit, temp b-tree for `DISTINCT` |

22 other statements over the table (Monitor facts, the runnable probe, the stuck counts and three writer statements) were explained before and after: no plan changed. The attention list was identical before and after.

## Writes

Index build: 82,301 rows read, 2,253 rows written. A state row entering the three statuses: 3 rows written; an ordinary state row update: 1. After `DROP INDEX` the Worker code answers as before the apply.

## Limits

- The production row counts and the real status mix were not read.
- `provenance` of the same route reads `film_metadata_history` up to 100,001 rows by its own contract. This change does not touch it, so the whole route is not proven to stay under the 20,000 rows of ADR 0273 in production.
- The Monitor's own reads over `catalog_enrichment_state` are unchanged.
