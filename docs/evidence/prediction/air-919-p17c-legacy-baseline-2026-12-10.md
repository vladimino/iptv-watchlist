# AIR-919 (P17c): baseline of the legacy whole-catalog prediction view read (offline evidence, 10 Dec 2026)

Captured 10 Dec 2026 (UTC) on main `533c1c9`. Level L0: a migrated sqlite D1 stand-in with synthetic production-shaped rows. No production read or write, no R2, no network, no model. Harness: `scripts/prediction-view-baseline.mjs` (`node --no-warnings --expose-gc scripts/prediction-view-baseline.mjs 200,2000,10000,21000`). Heap is `process.memoryUsage().heapUsed` sampled every millisecond in a Node process, **not** the 70 MB Worker isolate scenario `owner-limbo-memory-production-size`, which is measured separately.

What is measured: `PredictionD1.derivedIndex` (`src/prediction-d1.js`), the input of `derivedViewIndex` and so of `/api/enrichment/view`, `/api/catalog/available`, Finds, Similar, footer, health and limbo. Each film has one `prediction_pointer` row (`display_json` of about 480 bytes) and one `prediction_fingerprint` row (`features_json` of about 250 bytes).

| Films | Statements | Rows returned | Output JSON | Heap peak | Heap retained | Outcome |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 200 | 2 | 412 | 0.23 MB | 8.8 MB | 0.9 MB | ok |
| 2,000 | 14 | 4,012 | 2.3 MB | 15.7 MB | 7.7 MB | ok |
| 10,000 | 68 | 20,012 | 11.4 MB | 32.4 MB | 24.4 MB | ok |
| 21,000 | 134 | 40,212 | n/a | 35.2 MB | 27.2 MB | `prediction_domain_budget` (`overlay_rows`) |

Findings:

1. The cost is linear in the whole catalog, never in what a consumer needs: a consumer that wants one film pays for all of them (statements about `2 * films / 300`, one heap-resident map of every entry).
2. The legacy read has a **hard row cap** `PREDICTION_OVERLAY_ROWS = 20000` per table and fails closed above it (`prediction_domain_budget`, guard `overlay_rows`). A catalog above that size makes every view consumer unavailable. This is an existing cap of the old authority, recorded here so the new branch does not inherit it silently.
3. The two tables are read in parallel keyset pages and are not one snapshot.

Limits of this record: synthetic rows, no Ratings overlay, no JSON serialization of the HTTP response, no cold/warm cache distinction, no 70 MB isolate run. Those belong to the after-measurement of the new branch.
