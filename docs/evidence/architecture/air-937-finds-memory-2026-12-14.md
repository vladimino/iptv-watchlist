# AIR-937 Finds memory — 14 Dec 2026

Offline comparison of `GET /api/catalog/available` on one synthetic fixture. No production read or write. A Worker isolate OOM was not reproduced.

## What is proven

`tests/catalog-available-retention.mjs` loads the current route twice. One copy drops the composition maps before the title read. The other leaves the calls out. Both use the view-index fixture seam, 2 000 catalog records, a blocking title read, and `global.gc`. At that await a WeakRef checks the catalog, Watchlist document and view index the route itself assigned.

With the drop, those three are dead on the legacy path and on the scoped path. Without the drop, all three are still alive. The answers match aside from the clock (`generatedAt` and the window). Stubbed read counts match: 11 on the legacy path, 13 on the scoped path. The person marker is read before and after the body (`mode` canonical, generation 4). Neither path writes. Heap at the boundary on this fixture was about 15.1 MB while the maps were held and about 11.6 MB after the drop (legacy); the scoped pair was about 15.2 MB and 12.4 MB. Those are Node heap samples, not a limit.

The maps that outlive the locals are the fulfilled Watchlist promise and the `Promise.all` that retains it, plus the programme read promise. The route now clears those as well as the locals. The metadata gate, the Watchlist gate and the prediction scope stay, because the closing fences still read them. `tests/catalog-available-title-fence.mjs` still refuses a held marker and a move during the title read.

## What is not proven

The historical Finds `exceededMemory` / HTTP 503 (`error code: 1102`) on Worker `0ea67353` is a platform memory limit, not a typed title refusal. Keeping the maps alive across the title reads and the second fences is extra lifetime added by the cutover. That lifetime is a plausible contributor when another request holds its own maps. This fixture does not reach an isolate memory limit, so it does not prove that the lifetime caused those 503s or that the drop removes them. Live Finds acceptance is still outstanding.
