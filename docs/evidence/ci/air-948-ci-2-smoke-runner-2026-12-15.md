# AIR-948 CI-2: local dev smoke and the test runner

15 Dec 2026. Offline. No production read or write. Built on `ed087ab7`.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `local-dev-smoke.mjs` | One real Wrangler boot and the fixture endpoint smoke: programme, watchlist, started, enrichment view, catalog, footer, events and the admin reads | A second start that does not import again, an older migration chain that is imported again, and `--refresh`. Each one checks the same site |
| `run-tests-runner.mjs` | Shard partition, failure and timeout reporting, no orphan, cleanup of the temporary root, and a runner report one byte past the capture limit | The capture chunking sweep up to five tails past the limit, the 7 MB noisy report, and concurrency of eight files |

`local-dev-smoke.mjs` stays a serial-only file of the core plan. The runner's shard assertions are unchanged.

Both modes exited 0 on 15 Dec 2026 (UTC). Core: the runner 15:10:58–15:11:12, the smoke 15:11:12–15:11:28. Nightly: the runner 15:11:30–15:11:53, the smoke 15:11:53–15:12:24.

Not in this slice: the mixed-measurement audit, CI-3 and CI-4.
