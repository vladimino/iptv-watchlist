# AIR-764 — current-main offline peak-memory measurement of the canonical Person readers

18 Dec 2026. **Historical:** the matrix was captured on `main` 1e978019. The current-main remeasurement is [19 Dec 2026](air-764-peak-memory-workerd-2026-12-19.md). Offline. Synthetic data only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. `person_reader.ready` stays false. This is not production acceptance. Card [AIR-764](https://trello.com/c/wrfVmBBM). PR [#1697](https://github.com/vladimino/iptv-watchlist/pull/1697). The [16 Dec matrix](air-764-peak-memory-workerd-2026-12-16.md) remains historical (`main` 30dc31a, `dist/server/index.js`, low-cardinality fixture) and is not current proof. The later [attribution](air-764-memory-attribution-workerd-2026-12-16.md) and [A3 A/B](air-764-cast-ab-workerd-2026-12-16.md) figures are also earlier builds.

Measured tree: `main` 1e978019, which contains the inert A3 cast statement (#1689). `origin/main` later moved to 9c6ae2d9 by a docs-only AIR-952 commit; the bundle digests below are unchanged. Entry `dist/server/workflow-entry.js` digest `176aec395ea50bad`, `dist/server/index.js` digest `9a202dde9ae3daae` (prefixes of sha256). wrangler 4.151.1, workerd 1.20261012.1, `compatibility_date` 2026-10-18, Node v22.24.0. Strict config: production vars `PREDICTION_DB_REQUIRED=on` and `RATINGS_DB_REQUIRED=on`, six Workflow bindings, local D1 and R2 only.

## Question

The open gate is production-shaped peak memory for the 1,100-film watchlist and the populated programme cast, including concurrent page reads. The 16 Dec follow-up asked for the current bundled entry, strict local D1/R2, a representative distinct-holder fixture, and a measure finer than inspector heap if the harness cannot see the in-request peak. This slice does that measurement. It does not redesign the reader.

## What was run

The harness is `scripts/cohort-memory-workerd.mjs`. Relative to the 16 Dec instrument it now:

- records `Runtime.getHeapUsage` `embedderHeapUsedSize` and `backingStorageSize` with used and committed heap (`peakAccountedMiB` is used + embedder + backing storage);
- samples `VmRSS` of the workerd isolate process from `/proc` every 10 ms, including while a request holds the isolate;
- can take `HeapProfiler.takeHeapSnapshot` after the last round (`--snapshot`; the snapshot forces a GC, so retained size is not a peak);
- records allocation-sample count, bytes and ordinals on a `--profile` run.

`HeapProfiler.collectGarbage` is still not implemented (the inspector call times out). Sampled used heap remains a floor of the true V8 peak: the inspector answers only between isolate turns, and the longest sample gap is the same size as a request.

Fixtures, from `tests/watchlist-routes.mjs` with `AIR764_FANOUT`:

- `e6`: modelled on the AIR-465 E6 evidence. 1,100 cohort Films, 20,354 credit rows, 15,269 distinct holders, 11–26 credits per Film (median 19). This is the representative distinct-holder fixture of this slice. It is modelled, not a production census.
- `dense50`: every Film at 50 credits, 55,000 credit rows, 41,262 holders. A stress level, not a typical Film.

The routes list 1,102 Films (`w1`, `c0`..`c1099`, `new1`). Finds is the one offer `tmdb_91`. Canonical and legacy share a fixture. Every response is checked against the fixture oracle. `--concurrent 2` fires two copies of `/api/programme`, `/api/watchlist` and `/api/catalog/available` (six requests), the same bounded stress as the earlier slices.

```bash
AIR764_FANOUT=e6 AIR764_COHORT_DUMP=/path/e6 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
AIR764_FANOUT=dense50 AIR764_COHORT_DUMP=/path/dense50 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario all-concurrent --concurrent 2 --rounds 3
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 2 --snapshot --settle
```

Compact per-case summaries are in [the cases file](air-764-peak-memory-workerd-2026-12-18.cases.json). Unprofiled heap figures below are the 3-round runs. Snapshot and profiled runs are separate isolates and are not used as peak results. After independent review, the canonical E6 `--scenario all-concurrent --concurrent 2 --rounds 3` case was repeated on three further fresh isolates of the same rebuilt entry and fixture. Those repeats are the concurrent floor used below.

## Heap, isolate accounting and process RSS

MiB. A fresh isolate is 28.7 used / about 32.2 committed / 29.4 accounted / about 192 RSS. Sampled used, committed and accounted figures are floors. RSS is the whole workerd isolate process, not V8 heap and not the documented 128 MB isolate figure. Local workerd enforces no memory cap. The 128 MB figure is cited from earlier AIR-764 evidence and `docs/runbooks/discovery-ledger.md`; it was not re-read from Cloudflare in this slice. No pass threshold is set here.

| fixture | mode | scenario | used | committed | accounted | embedder | RSS | heap samples (longest gap ms) | RSS samples (longest gap ms) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| e6 | canonical | programme alone | 74.5 | 102.8 | 76.6 | 1.8 | 475.0 | 6 (1,449) | 380 (14) |
| e6 | canonical | watchlist alone | 72.8 | 88.5 | 74.8 | 1.7 | 443.9 | 6 (1,358) | 340 (11) |
| e6 | canonical | three at once | 73.3 | 124.6 | 77.0 | 3.4 | 615.8 | 9 (1,565) | 776 (87) |
| e6 | canonical | three at once ×2 (6 requests), reproduced range of three fresh isolates | 97.0–107.0 | 142.1–146.6 | 100.3–110.7 | 3.3–4.2 | 766.7–784.8 | 12 (3,632–4,545) | 1,369–1,397 (104–113) |
| e6 | legacy | programme alone | 41.3 | 52.8 | 42.6 | 1.0 | 287.2 | 6 (439) | 110 (11) |
| e6 | legacy | three at once | 53.0 | 73.8 | 55.1 | 2.1 | 366.5 | 9 (540) | 250 (20) |
| e6 | legacy | three at once ×2 (6 requests) | 64.4 | 115.1 | 67.5 | 2.8 | 514.5 | 8 (1,339) | 442 (24) |
| dense50 | canonical | programme alone | 88.4 | 147.9 | 90.0 | 1.4 | 569.7 | 6 (2,283) | 586 (13) |
| dense50 | canonical | three at once ×2 (6 requests) | 108.1 | 181.9 | 110.0 | 2.7 | 791.3 | 12 (5,540); 3 missed samples | 2,145 (257) |
| dense50 | legacy | programme alone | 41.6 | 51.3 | 42.9 | 1.0 | 289.0 | 6 (466) | 117 (11) |

Backing storage stayed 0.3 MiB in every run. Embedder heap rose with concurrency (canonical e6: 1.8 programme alone, 3.3–4.2 with six requests on the repeat isolates). Accounted isolate memory is therefore close to used heap; the earlier "external / ArrayBuffer unobserved" gap is closed for these two fields, and they do not explain the canonical cost.

The first-matrix isolate of the same six-request canonical e6 case recorded 121.4 used / 157.7 committed / 127.8 accounted, 14 heap samples, longest heap gap 3,591 ms. That isolate is kept in the cases file. The three later fresh isolates recorded 97.0–107.0 used / 100.3–110.7 accounted, so the concurrent floor of this harness, fixture and entry is that reproduced range.

## Repeat of canonical E6 six overlapping requests

Same command, same dump, same rebuilt `workflow-entry.js` digest `176aec395ea50bad`. Each row is one fresh isolate, three rounds, `--concurrent 2`. All three runs are `ok:true`, `noObservedStateChange:true`, ids hash `5686f8c192b1`, canonical cast hash `2ba201dc9f9b`, 15,269 holders, 0 missed heap samples.

| isolate | used | accounted | committed | heap samples | longest heap gap ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 101.9 | 105.7 | 144.4 | 12 | 3,802 |
| 2 | 97.0 | 100.3 | 146.6 | 12 | 4,545 |
| 3 | 107.0 | 110.7 | 142.1 | 12 | 3,632 |

Reproduced sampled floor: 97.0–107.0 MiB used, 100.3–110.7 MiB accounted, 142.1–146.6 MiB committed. Sampled heap remains a floor. The reproduced accounted range is below the documented 128 MB isolate figure. Committed heap on these isolates is still above that cited figure. The gate stays open: sampled heap is a floor, committed is a separate figure from the unreproduced 127.8 accounted reading, and no pass threshold is declared.

Every unprofiled run is `ok:true` and `noObservedStateChange:true` (270 D1 tables and the R2 object index). That is no observed net change, not a trace of write calls. Response bytes: canonical e6 programme 4,007,669 and watchlist 2,511,361; dense50 programme 10,005,028 and watchlist 5,931,021; legacy programme 681,480 and watchlist 656,761 on both fixtures. Ids hash `5686f8c192b1` on every list. Canonical e6 cast hash `2ba201dc9f9b`, dense50 `5f578e69ac40`, legacy `1fdd492e1dc5`. Finds bytes 1,549 canonical / 1,443 legacy.

Latency is local workerd on this container, not a production figure. Canonical e6 programme 1,211–1,417 ms; six overlapping canonical e6 requests stretch watchlist to 2,643–5,179 ms. Legacy e6 programme 349–431 ms.

RSS moved throughout each request (longest RSS gap 11–14 ms on a single route, 104–113 ms on the six canonical e6 repeat isolates, 257 ms on six dense50 requests). Inspector heap still missed the interior of the request (longest heap gap 1.4 s on canonical e6 programme, 3.6–4.5 s on the six e6 repeat isolates, 5.5 s on six dense50 requests). RSS therefore sees in-request process growth that the inspector cannot sample; it does not convert that growth into isolate accounting.

## Settle and snapshot

After two canonical e6 programme rounds, 20 heap reads at 250 ms with no request: used stayed 61.3 MiB (committed 78.3, accounted 62.9). V8 did not collect in that window. `HeapProfiler.takeHeapSnapshot` then reported 153,386 nodes and 29.1 MiB retained self-size; used heap after the snapshot was 28.8 MiB. After two rounds of six overlapping canonical e6 requests, the snapshot retained 29.8 MiB and used heap fell to 29.5 MiB. The high sampled used figures are therefore live heap plus uncollected garbage, not a retained set of about 70–120 MiB. A production isolate is limited by peak during the request, not by the post-GC retained set. Snapshot runs are not peak figures: the two-round programme snapshot isolate peaked at 61.3 used, against 74.5 on the three-round unprofiled run.

## Allocation volume (one profiled run)

Canonical e6 programme, two rounds, sampling interval 4,096 B. 36,526 allocation samples, 213,761,596 sampled bytes, largest sample 7,241,224 B. Sample ordinals are not a monotonic clock (`[36525, 2918]`), so they are an allocation-event list, not an in-request live-heap timeline. Total sampled allocation 206.8 MiB over two rounds, about 103.4 MiB per request. Credit call site (`catalogEmbeddedCast` + `readBatch`) 35.71 MiB over two rounds, about 17.9 MiB per request, with `_send` 22.79 and `join` 11.43 of the two-round total. That matches the A3 A/B allocation result (about 18.0 MiB under the credit call site on e6) and is allocation volume, not peak. Profiled heap peaks are not used.

## Reading

1. On the representative e6 fixture, canonical costs more than legacy on the same current bundle: programme alone 74.5 used / 76.6 accounted against 41.3 / 42.6; six overlapping requests 97.0–107.0 / 100.3–110.7 on the repeat isolates against 64.4 / 67.5.
2. The reproduced six-request canonical e6 sampled floor is 97.0–107.0 MiB used and 100.3–110.7 MiB accounted. That accounted range is below the documented 128 MB isolate figure. The first-matrix isolate recorded 121.4 / 127.8; the later isolates recorded the lower range. The true in-request peak is unobserved and can only be higher than a floor. Committed heap on the repeat isolates was 142.1–146.6 MiB. This is a reader-cost signal under concurrent page reads. Local workerd has no cap, the 128 MB figure was not re-read from Cloudflare in this slice, and no threshold is declared.
3. dense50 raises the single-route floor further (programme 88.4 used / 147.9 committed). Its six-request used floor (108.1) is inside the reproduced e6 six-request used range, with a 5.5 s sample gap and three missed inspector samples, so that cell is a weaker floor, not a lower peak.
4. After a snapshot GC the isolate returns to about 29 MiB used. The cost is peak during and immediately after the read, including garbage V8 has not collected, not a leak that remains live.
5. Process RSS on the six canonical e6 repeat isolates reached 766.7–784.8 MiB from a 192 MiB fresh process. RSS is not compared with 128 MB.

The peak-memory gate stays open. `person_reader.ready` stays false. No reader, cap, response shape or registry change is made in this slice. A reader change, if taken, needs its own plan. G8 stays with Predictions.

## Limits

Modelled fixtures; one machine; sampled heap is a floor; RSS is process-wide; snapshot retained size is post-GC; the profiler measures allocation volume; two to three rounds; the strict config differs from production by local D1/R2 ids, a dummy TMDB token, and dropped `ai`, cron and version-metadata bindings; the 128 MB figure was not re-read from Cloudflare; `main` moves on.
