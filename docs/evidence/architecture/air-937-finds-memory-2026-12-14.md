# AIR-937 Finds memory — 14 Dec 2026

Offline comparison of `GET /api/catalog/available` on one synthetic fixture. No production read or write. A Worker isolate OOM was not reproduced.

## What is proven

`tests/catalog-available-retention.mjs` loads the current route twice. One copy drops the composition maps before the title read. The other leaves the calls out. Both use the view-index fixture seam, 2 000 catalog records, a blocking title read, and `global.gc`. At that await a WeakRef checks the catalog, Watchlist document and view index the route itself assigned.

With the drop, those three are dead on the legacy path and on the scoped path. Without the drop, all three are still alive. The answers match aside from the clock (`generatedAt` and the window). Stubbed read counts match: 11 on the legacy path, 13 on the scoped path. The person marker is read before and after the body (`mode` canonical, generation 4). Neither path writes. Heap at the boundary on this fixture was about 15.1 MB while the maps were held and about 11.6 MB after the drop (legacy); the scoped pair was about 15.2 MB and 12.4 MB. Those are Node heap samples, not a limit.

The maps that outlive the locals are the fulfilled Watchlist promise and the `Promise.all` that retains it, plus the programme read promise. The route now clears those as well as the locals. The metadata gate, the Watchlist gate and the prediction scope stay, because the closing fences still read them. `tests/catalog-available-title-fence.mjs` still refuses a held marker and a move during the title read.

## What is not proven

The historical Finds `exceededMemory` / HTTP 503 (`error code: 1102`) on Worker `0ea67353` is a platform memory limit, not a typed title refusal. Keeping the maps alive across the title reads and the second fences is extra lifetime added by the cutover. That lifetime is a plausible contributor when another request holds its own maps. This fixture does not reach an isolate memory limit, so it does not prove that the lifetime caused those 503s or that the drop removes them. Live Finds acceptance is still outstanding.

## 15 Dec 2026 — stored invocations and the catalog column read

Two later read-only `GET /api/catalog/available` calls, after the map drop was deployed, also ended `exceededMemory`. Stored Worker telemetry (no new request to the route): wall 38430 ms and 38413 ms, CPU 1444 ms and 1857 ms, script versions `c346875b-0571-4a55-8f6a-fe6171bea278` and `998376cc-c566-4300-b0e9-2207cbb10c6a`. Each invocation logged one `discovery_catalog_read` before the memory error: 14653 rows, projected true, 1693 ms and 2516 ms. That flag means the caller passed a JavaScript `project`. It does not mean D1 extracted columns. `readCatalog` still selected `payload_json` for every current admission unless `fields` was set, and Finds did not set it.

The published Finds path now passes the 16 fields the route reads. `tmdbId` and `canonicalIdentity` are added by the reader. Show history stays on the programme, so it is not selected. The R2 copy still projects in process and keeps shows. After each film is built, the field value columns are cleared, as the raw path clears `payload_json`.

`tests/catalog-available-field-bytes.mjs` runs `catalogAvailableRoute` on the real D1 reader with 14 653 admissions. Three films air. The rest carry overview, synopsis, credits, six shows and an unused `discoveredAt`. One call deletes `fields` and is the previous select of `payload_json`. The other is the current select. Serialized result rows were 27 854 424 bytes against 20 615 842. Heap held by that result after `gc` was 120 139 944 bytes against 86 716 136. The Finds bodies matched, including order and the three films, and the bucket recorded no writes. The fixture has no `PredictionViewRead`, so this is the legacy compose, one catalog read. It does not load the canonical metadata reader. It does not reproduce an isolate OOM and does not claim the historical 1102 is cleared.
