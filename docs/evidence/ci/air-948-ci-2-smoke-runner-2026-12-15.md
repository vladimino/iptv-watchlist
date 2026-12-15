# AIR-948 CI-2: local dev smoke and the test runner

15 Dec 2026. Offline. No production read or write. Built on `ed087ab7`.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `local-dev-smoke.mjs` | One real Wrangler boot and the fixture endpoint smoke: programme, watchlist, started, enrichment view, catalog, footer, events and the admin reads | A second start that does not import again, an older migration chain that is imported again, and `--refresh`. Each one checks the same site |
| `run-tests-runner.mjs` | Shard partition, failure and timeout reporting, no orphan, cleanup of the temporary root, a direct capture split across the head boundary, and a runner report one byte past the limit on both streams | The capture chunking sweep up to five tails past the limit, the 7 MB noisy report, and concurrency of eight files |

`local-dev-smoke.mjs` stays a serial-only file of the core plan. The runner's shard assertions are unchanged.

Both modes exited 0 on 15 Dec 2026 (UTC) after the review fixes. Core: the runner 15:22:55–15:23:09, the smoke 15:23:09–15:23:19. Nightly: the runner 15:23:19–15:23:42, the smoke 15:23:42–15:24:13. The core smoke line names only the one boot. The nightly line also names the second start, the stale chain and `--refresh`.

Not in this slice: the mixed-measurement audit, CI-3 and CI-4.
