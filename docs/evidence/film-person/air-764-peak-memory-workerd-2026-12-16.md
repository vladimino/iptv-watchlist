# AIR-764 — offline peak-memory measurement of the canonical Person readers in workerd

16 Dec 2026. Offline. Synthetic data only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. `person_reader.ready` stays false. This is not production acceptance.

## What was run

The bundle at `main` 30dc31a (`npm run build`, `dist/server/index.js`) ran under `wrangler dev --local` (wrangler 4.151.1, `compatibility_date` 2026-10-18, Node v22.23.5). Its heap was read with the inspector call `Runtime.getHeapUsage` while the routes ran. The harness is `scripts/cohort-memory-workerd.mjs`, built on the pattern of `scripts/footer-memory-workerd.mjs`.

The data is the AIR-946 cohort of `tests/watchlist-routes.mjs` (the `watchlist-cast-cohort` nightly case): 1,100 populated Watchlist members plus `w1` and `new1` (1,102 Films), a programme offer `tmdb_91` for Finds, real cast and name facts, the current schema (migrations through 0081) and the existing caps. Both prepared databases and their R2 objects are written to disk by that test when `AIR764_COHORT_DUMP=DIR` is set, then loaded into local D1 and R2 for the harness:

```bash
AIR764_COHORT_DUMP=/path/dir IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
node scripts/cohort-memory-workerd.mjs --dump /path/dir --mode canonical --scenario all-concurrent --concurrent 2 --rounds 5
```

Each invocation starts a fresh isolate for one mode and one scenario. Scenarios are one route alone (`programme`, `watchlist`, `finds`) and `all-concurrent`, which fires `/api/programme`, `/api/watchlist` and `/api/catalog/available` at once, which is what a page load does. `--concurrent 2` fires two copies of those three (six requests). Five rounds each, so the sampled maximum covers five cold-to-warm passes. Two copies is a bounded stress level chosen as one more than the page load; it is not a measured production concurrency.

## Results

Heap in MiB as `Runtime.getHeapUsage` reports it (`used` is live plus uncollected garbage, `committed` is the V8 heap size). The fresh isolate before any request is 28.2 used / 31.8 committed in every run.

| mode | scenario | peak used | peak committed | samples | longest gap between samples |
| --- | --- | ---: | ---: | ---: | ---: |
| canonical | programme | 68.4 | 96.1 | 10 | 947 ms |
| canonical | watchlist | 48.3 | 85.6 | 10 | 862 ms |
| canonical | finds | 44.9 | 61.5 | 10 | 284 ms |
| canonical | all three at once | 78.0 | 112.0 | 13 | 1,733 ms |
| canonical | all three × 2 (6 requests) | 83.9 | 128.8 | 18 | 2,908 ms |
| legacy | programme | 48.1 | 67.0 | 10 | 392 ms |
| legacy | watchlist | 41.1 | 55.9 | 10 | 346 ms |
| legacy | finds | 40.2 | 66.5 | 10 | 256 ms |
| legacy | all three at once | 61.1 | 101.7 | 15 | 596 ms |
| legacy | all three × 2 (6 requests) | 71.0 | 116.7 | 16 | 1,343 ms |

Per request, in a single-route scenario: canonical programme 738–938 ms, 775,639 bytes; canonical watchlist 732–852 ms, 750,496 bytes; canonical Finds 183–286 ms, 1,549 bytes; legacy programme 291–387 ms, 681,480 bytes; legacy watchlist 271–340 ms, 656,761 bytes; legacy Finds 149–258 ms, 1,443 bytes. Latency is local workerd on this container and is not a production figure.

Every response was 200 and parsed as JSON. In both modes the programme and watchlist lists return the same 1,102 Film ids (ids hash `5686f8c192b1`, identical across modes and across every round and copy) and Finds returns the same one id (`f087396451b2`). The cast payload hash is one value per mode and route across every round and copy (canonical `568b1f62daa3` for both lists, legacy `1fdd492e1dc5`), so a repeated or concurrent read returns the same cast. The two modes differ by design: legacy serves stored cast, canonical serves the holder cast.

No GET wrote. Before and after each run the harness compared 269 user tables of the local D1 database (row count and content hash) and the R2 object index (key, etag, size, version); none changed. Wrangler's own bookkeeping files are not compared.

## What this does and does not show

- Canonical costs more than legacy on the same cohort: about +20 MiB used and +29 MiB committed on the programme route alone, and about +17 MiB used and +10 MiB committed when the three routes run at once.
- The highest committed figure, 128.8 MiB, is with six overlapping requests on canonical. It is close to the documented Workers isolate memory limit of 128 MB (also cited in `docs/runbooks/discovery-ledger.md`; not re-read from Cloudflare in this slice). It is not a measurement against that limit: local workerd enforces no cap, and committed includes memory V8 has not yet returned.
- The inspector cannot force a garbage collection in this workerd, so `used` includes garbage V8 had not collected. The sampled value is a floor of the true peak, not a ceiling: a request runs synchronously for most of its length, the inspector answers only between turns of the isolate's event loop, and the longest gap between samples is the same size as a request (up to 2.9 s with six requests). The true peak inside a request is unobserved.
- Not observed: external memory, `ArrayBuffer` memory, total isolate accounting, and the retained heap after a forced GC. The figures compare modes and concurrency on one pinned bundle; they are not a production peak.
- No threshold was invented, and no production acceptance is declared from sampled heap. The peak-memory gate stays open.

## Open and bounded follow-up options (for owner review)

The evidence does not prove that canonical programme and watchlist fit the isolate limit under production concurrency, and it does not prove that they do not. Options, each separate from this slice:

1. Reduce the response held at once on the canonical list routes: the 1,102-Film body is 0.75–0.78 MB, and canonical holds the per-Film cast, name and proof rows alongside it. This run does not attribute the extra heap to either; attribution is part of that plan. It changes the reader and needs its own plan.
2. Measure inside a request with a finer instrument than the inspector heap (a V8 sampling heap profile or an allocation counter under `--expose-gc` in Node as a proxy), still offline.
3. A single bounded, owner-approved production observation of isolate memory under natural traffic after activation, with a stop condition. This is an L2 read and needs its own GO.

G8 stays with the Predictions stream. Nothing here changes a writer, a reader, a cap or the registry readiness.
