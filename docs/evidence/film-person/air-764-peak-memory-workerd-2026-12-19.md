# AIR-764 — current-main offline peak-memory remesure of the canonical Person readers

19 Dec 2026. Offline. Synthetic data only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. `person_reader.ready` stays false. This measurement is not production acceptance. Card [AIR-764](https://trello.com/c/wrfVmBBM). The owner closed the peak-memory gate on 19 Dec 2026 22:32 Madrid ([comment 6b26f7f30e2a604584ac95fb](https://trello.com/c/wrfVmBBM#comment-6b26f7f30e2a604584ac95fb)): the gate closes if the sampled accounted floor is below 128 MB. On the merged cases the maximum `peakAccountedMiB` is 125.3 and all 13 cells are below 128. The sampled floor is not the in-request isolate peak, and committed heap was above 128. G8 is independently accepted. The [18 Dec matrix](air-764-peak-memory-workerd-2026-12-18.md) remains the previous current-main measurement and is not this slice's proof. The [16 Dec matrix](air-764-peak-memory-workerd-2026-12-16.md) remains historical.

Measured tree: `main` `9a46ee60c5f7ed920a33c3b7c1059b75cd64f616`. Entry `dist/server/workflow-entry.js` digest `176aec395ea50bad`, `dist/server/index.js` digest `38e40da9b29b463c` (prefixes of sha256). wrangler 4.151.1, workerd 1.20261012.1, `compatibility_date` 2026-10-18, Node v22.24.0. Strict config: production vars `PREDICTION_DB_REQUIRED=on` and `RATINGS_DB_REQUIRED=on`, six Workflow bindings, local D1 and R2 only.

After this matrix finished, `origin/main` moved to `ec5cb9cc86134b4ddc37e0514cbad1b35b12fb41`. Those later commits did not change `src/canonical-catalog-reader.js`, `src/film-person-authority.js`, `CANONICAL_CREDIT_SELECTION_SQL`, or `build.mjs`. They are unrelated prediction, events, docs, ADR and G8 evidence: `ef210905` (#1710), `0e737f87` (#1712), `4fe0f0dc` (#1713), `45694fdf` (#1714), `ec5cb9cc` (#1717). A rebuild of that later tree kept the entry digest `176aec395ea50bad` and changed `dist/server/index.js` to `8a225ec9f8b75d36` because unrelated bundled modules moved. That later index digest is not a remesure trigger for this reader-path pin.

## Question

The gate is production-shaped peak memory for the 1,100-film watchlist and the populated programme cast, including concurrent page reads. This slice remesured that gate on the pinned tree, re-read the Cloudflare isolate limit, and tried to observe or conservatively bound the in-request isolate peak. It did not change the reader, caps, response shape, `person_reader.ready`, G8, cutover, flags, Tasks or migrations. The later owner close uses the sampled accounted floor against 128 MB; that close is recorded below.

## Isolate limit, re-read 19 Dec 2026

[Workers limits, Memory](https://developers.cloudflare.com/workers/platform/limits/#memory), read 19 Dec 2026: **Memory per isolate 128 MB**. "Each isolate can consume up to 128 MB of memory, including the JavaScript heap and WebAssembly allocations. This limit is per-isolate, not per-invocation. A single isolate can handle many concurrent requests." The same page states that when an isolate exceeds 128 MB, the runtime lets in-flight requests complete and creates a new isolate for subsequent requests.

[Wrangler configuration, limits](https://developers.cloudflare.com/workers/wrangler/configuration/#limits), read 19 Dec 2026: "Limits are only enforced when deployed to Cloudflare's network, not in local development." Local workerd on this slice enforced no isolate memory cap. No pass threshold is set here.

## What was run

The harness is the existing `scripts/cohort-memory-workerd.mjs`. Sampled `Runtime.getHeapUsage` remains used, committed, embedder heap and backing storage; `peakAccountedMiB` is used + embedder + backing storage. Process `VmRSS` is sampled from `/proc`. The inspector still answers only between isolate turns, so sampled heap is a floor.

Fixtures, from `tests/watchlist-routes.mjs` with `AIR764_FANOUT`:

- `e6`: 1,100 cohort Films, 20,354 credit rows, 15,269 distinct holders, 11–26 credits per Film (median 19). Representative fixture of this slice. Modelled, not a production census.
- `dense50`: every Film at 50 credits, 55,000 credit rows, 41,262 holders. Labelled stress cell, not the representative gate fixture.

```bash
AIR764_FANOUT=e6 AIR764_COHORT_DUMP=/tmp/air764-e6-d472 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
AIR764_FANOUT=dense50 AIR764_COHORT_DUMP=/tmp/air764-dense50-d472 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
node scripts/cohort-memory-workerd.mjs --dump /tmp/air764-e6-d472 --config strict --mode canonical --scenario programme --rounds 3
node scripts/cohort-memory-workerd.mjs --dump /tmp/air764-e6-d472 --config strict --mode canonical --scenario watchlist --rounds 3
node scripts/cohort-memory-workerd.mjs --dump /tmp/air764-e6-d472 --config strict --mode canonical --scenario all-concurrent --concurrent 1 --rounds 3
node scripts/cohort-memory-workerd.mjs --dump /tmp/air764-e6-d472 --config strict --mode canonical --scenario all-concurrent --concurrent 2 --rounds 3
```

The same harness was run for the paired legacy controls, the dense50 stress cells, and three further fresh isolates of the canonical E6 six-request case. Compact per-case summaries are in [the cases file](air-764-peak-memory-workerd-2026-12-19.cases.json). Every unprofiled run is `ok:true` and `noObservedStateChange:true` (270 D1 tables and the R2 object index).

## In-request isolate peak: still unobserved

Two offline probes of one canonical E6 `/api/programme` request on the measured bundle asked whether local workerd can expose isolate memory during the request.

Inspector domains on this workerd were `Runtime`, `Debugger`, `Profiler`, `HeapProfiler` and `Schema`. There is no `Memory` domain. `Memory.getDOMCounters` returned method-not-found. `HeapProfiler.collectGarbage` timed out. `Debugger.enable` timed out; `Debugger.pause` did not pause the isolate.

On the measured-bundle probe, `Runtime.getHeapUsage` answered twice during a 1,298 ms request: once in 2 ms at 31.2 MiB used, then once after 1,355 ms at 49.7 MiB used, matching the post-request heap. Fast interior answers: 0. Process RSS on that probe rose from about 219 MB to 356 MB. `HeapProfiler.startSampling` produced 102 allocation samples / 1.07 MB sampled bytes; that is allocation volume, not live heap. CPU `Profiler` produced a node tree, not isolate memory.

RSS remains a process-growth witness. Committed heap remains a V8 figure sampled between turns. Allocation volume is not peak. None of those figures is a conservative isolate bound of the in-request peak. The in-request isolate peak is still unobserved and unbounded.

## Heap, isolate accounting and process RSS

MiB. A fresh isolate is 28.7 used / about 32.1 committed / 29.4–29.5 accounted / about 192 RSS. Sampled used, committed and accounted figures are floors. RSS is the whole workerd isolate process, not V8 heap and not the 128 MB isolate figure.

| fixture | mode | scenario | used | committed | accounted | embedder | RSS | heap samples (longest gap ms) | RSS samples (longest gap ms) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| e6 | canonical | programme alone | 73.5 | 101.8 | 75.6 | 1.8 | 471.1 | 6 (1,254) | 327 (11) |
| e6 | canonical | watchlist alone | 72.8 | 89.0 | 74.8 | 1.7 | 446.1 | 6 (1,205) | 313 (11) |
| e6 | canonical | three at once | 81.6 | 114.8 | 84.5 | 2.7 | 625.5 | 10 (1,262) | 686 (68) |
| e6 | canonical | three at once ×2 (6 requests), first matrix isolate | 119.9 | 152.6 | 125.3 | 5.0 | 772.1 | 12 (3,312) | 1,293 (74) |
| e6 | canonical | six requests, three later fresh isolates | 96.6–114.0 | 141.6–155.8 | 100.5–119.4 | 4.2–5.2 | 754.1–780.5 | 12 (3,303–3,389) | 1,303–1,325 (66–68) |
| e6 | legacy | programme alone | 41.5 | 52.8 | 42.7 | 1.0 | 284.5 | 6 (406) | 98 (11) |
| e6 | legacy | three at once | 53.9 | 72.3 | 56.2 | 2.1 | 369.0 | 9 (442) | 225 (14) |
| e6 | legacy | three at once ×2 (6 requests) | 70.6 | 114.9 | 73.7 | 2.8 | 506.1 | 8 (1,134) | 366 (15) |
| dense50 | canonical | programme alone | 88.4 | 147.7 | 90.1 | 1.4 | 564.6 | 6 (2,038) | 540 (11) |
| dense50 | canonical | three at once ×2 (6 requests) | 100.2 | 178.4 | 102.5 | 2.6 | 810.3 | 13 (3,666); 1 missed sample | 2,053 (167) |
| dense50 | legacy | programme alone | 41.3 | 52.6 | 42.6 | 1.0 | 283.9 | 6 (409) | 106 (11) |

Backing storage stayed 0.3 MiB in every run. Accounted isolate memory stayed close to used heap.

## Repeat of canonical E6 six overlapping requests

Same command, same dump, same rebuilt entry digest `176aec395ea50bad` and index digest `38e40da9b29b463c`. Each row is one fresh isolate, three rounds, `--concurrent 2`. All three runs are `ok:true`, `noObservedStateChange:true`, ids hash `5686f8c192b1`, canonical cast hash `2ba201dc9f9b`, 15,269 holders, 0 missed heap samples.

| isolate | used | accounted | committed | heap samples | longest heap gap ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 114.0 | 119.4 | 155.8 | 12 | 3,303 |
| 2 | 96.6 | 100.5 | 141.6 | 12 | 3,358 |
| 3 | 112.9 | 117.0 | 147.2 | 12 | 3,389 |

Repeat sampled floor: 96.6–114.0 MiB used, 100.5–119.4 MiB accounted, 141.6–155.8 MiB committed. The first-matrix isolate of the same case recorded 119.9 / 125.3 / 152.6. Sampled heap remains a floor. The highest sampled accounted figure of these four isolates is 125.3 MiB, below the re-read 128 MB isolate figure. Committed heap on these isolates is 141.6–155.8 MiB. The true in-request peak is unobserved and can only be higher than a floor. This measurement slice declared no pass threshold. The later owner close uses the sampled accounted floor against 128 MB.

Response bytes: canonical e6 programme 4,007,669 and watchlist 2,511,361; dense50 programme 10,005,028 and watchlist 5,931,021; legacy programme 681,480 and watchlist 656,761 on both fixtures. Ids hash `5686f8c192b1` on every list. Canonical e6 cast hash `2ba201dc9f9b`, dense50 `5f578e69ac40`, legacy `1fdd492e1dc5`. Finds bytes 1,582 canonical / 1,476 legacy.

Latency is local workerd on this container, not a production figure. Canonical e6 programme 1,081–1,237 ms. Legacy e6 programme 299–402 ms.

RSS moved throughout each request (longest RSS gap 11 ms on a single canonical route, 66–74 ms on the six canonical e6 isolates). Inspector heap still missed the interior of the request (longest heap gap 1.3 s on canonical e6 programme, 3.3–3.4 s on the six e6 isolates, 3.7 s on six dense50 requests).

## Reading

1. On the representative e6 fixture, canonical costs more than legacy on the same bundle: programme alone 73.5 used / 75.6 accounted against 41.5 / 42.7; six overlapping requests 96.6–114.0 / 100.5–119.4 on the repeat isolates against 70.6 / 73.7.
2. The six-request canonical e6 sampled floor of this pin is 96.6–114.0 MiB used and 100.5–119.4 MiB accounted on the three repeat isolates, with the first-matrix isolate at 119.9 / 125.3. Those accounted figures sit below the re-read 128 MB isolate figure. They are floors. Committed heap on the same isolates was 141.6–155.8 MiB. Local workerd has no cap. This measurement slice declared no threshold. The later owner close uses the sampled accounted floor against 128 MB.
3. dense50 raises the single-route floor further (programme 88.4 used / 147.7 committed). Its six-request used floor (100.2) sits inside the e6 six-request used range, with a 3.7 s sample gap and one missed inspector sample, so that cell is a weaker floor, not a lower peak.
4. Process RSS on the six canonical e6 isolates reached 754.1–780.5 MiB from a 192 MiB fresh process. RSS is not compared with 128 MB.

The in-request isolate peak was not bounded. `person_reader.ready` stays false. No reader, cap, response shape or registry change is made in this slice. G8 stays with Predictions.

## Owner close — 19 Dec 2026 22:32 Madrid

The owner closed the peak-memory gate ([AIR-764 comment 6b26f7f30e2a604584ac95fb](https://trello.com/c/wrfVmBBM#comment-6b26f7f30e2a604584ac95fb)). Criterion: the gate closes if the sampled accounted floor is below 128 MB. On the merged cases of this matrix, maximum `peakAccountedMiB` is 125.3 (canonical E6, six requests, first-matrix isolate). The other 12 cells are lower. All 13 cells are `ok:true` and below 128. On that criterion the peak-memory gate is closed.

The remaining limit stays recorded: the sampled floor is not the in-request isolate peak, and committed heap was above 128. Concurrent canonical committed figures on this matrix are 141.6–155.8 MiB on the E6 six-request isolates and 178.4 MiB on dense50 six requests. Closing the gate does not flip `person_reader.ready` and does not authorize cutover. G8 is independently accepted.

## Owner choices after the close

The close criterion is chosen: sampled accounted floor below 128 MB. The other named choices were not required to close this gate and remain unchosen:

1. **Unobserved interior.** The in-request isolate peak is still unobserved. The owner accepted the sampled accounted floor as the close figure, with that limit recorded.
2. **dense50.** The 50-credit stress cell is included in the 13 merged cases; its accounted floor is 90.1 / 102.5, below 128.
3. **Product shape.** Any later proposal to lower a cap, shrink the embedded cast, or change the response to save memory.

## Limits

Modelled fixtures; one machine; sampled heap is a floor; RSS is process-wide; the inspector cannot sample isolate heap during a request; allocation sampling is not live heap; two to three rounds; the strict config differs from production by local D1/R2 ids, a dummy TMDB token, and dropped `ai`, cron and version-metadata bindings; later `main` commits after the measured SHA are recorded above and were not remesured.
