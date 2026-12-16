# AIR-764 — offline memory attribution of the canonical Person readers in workerd

16 Dec 2026. Offline. Synthetic data only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. `person_reader.ready` stays false. The peak-memory gate stays open and G8 stays with Predictions. This is not production acceptance and the fan-out densities below are modelled, not production densities.

Dated 16 Dec 2026 on `main` 73fec0e, bundle `dist/server/workflow-entry.js` sha256 prefix `af7b4cc82db5f480`, wrangler 4.151.1, workerd 1.20261012.1, `compatibility_date` 2026-10-18, Node v22.23.5. Later builds can differ.

## Question

The [first measurement](air-764-peak-memory-workerd-2026-12-16.md) showed the canonical readers above the legacy ones on the low-cardinality cohort, but not why, and not how the cost grows with credits per Film. This slice attributes it.

## What was run

- **Entry and config.** `--config strict` (default) derives a config from `wrangler.jsonc`: main `dist/server/workflow-entry.js`, the six Workflow bindings, `PREDICTION_DB_REQUIRED=on`, `RATINGS_DB_REQUIRED=on`, the limits. Offline substitutions only: local D1 and R2 ids, the `ai` binding, cron triggers and version metadata dropped, a dummy `TMDB_API_READ_ACCESS_TOKEN`. One local data preparation: the cohort DB carries the EPG checkpoint marker `r2`, which in strict mode returns 502 `epg_checkpoint_unavailable`, so a copy of the fixture gets `epg_checkpoint_authority` set to `d1`, generation 1 (checked as one changed row). No stand-in bypass is used. Other authority markers are as the cohort case builds them.
- **Fixtures** (same fixture for canonical and legacy, one fixture per run, exact oracle on every route of every run):
  - `control`: the cohort of the first measurement (1,102 Films, about 2 credits per Film, 4 roster Persons).
  - `e6`: modelled on the E6 evidence of AIR-465 (391 Watchlist Films, 8,600 credit rows, 6,452 distinct Persons, about 75% new Persons, lists of 11-26 credits, 30 Films at the 50-credit unit cap). Credits per Film 11-26 (median 19, mean 18.5), 20,354 credit rows (1,467 director, 18,887 actor), 15,269 distinct holders, Person records and name facts.
  - `dense50`: an upper density consistent with the 50-credit unit cap of the same evidence: 50 credits per Film (2 directors, 48 actors), 55,000 credit rows, 41,262 holders. AIR-686 measures 11.2 credits per Film globally (116,114 on 10,383 Films), so `dense50` is a stress level, not a typical Film.
  - Every fourth credit slot reuses an earlier Person, so about 75% of slots are new Persons. The `CAST_CAP` of 200 per role is never reached and the read batch is 8 Films.
  - Fan-out is generated at insert time by `tests/support/cohort-fanout.mjs` (`AIR764_FANOUT=control|e6|dense50` on the cohort case), because the schema triggers refuse deleting Person records and require the Film-Person authority marker open for inserts. Its pure shape is pinned by `tests/cohort-fanout.mjs`.
- **Oracle.** Every cohort Film is compared to the exact expected cast of the fixture (canonical: id, display name, holder, original name per credit in order; legacy: the stored cast; Finds offer `tmdb_91`). For `control`, Film `c1` is excluded as in the cohort case. A tampered alias in a copy of `e6` makes the harness exit 1 (first differing Film `c0`).
- **Net state.** All 24 unprofiled and 8 profiled runs: `ok:true` and `noObservedStateChange:true` (270 D1 tables and the R2 object index compared before and after). That is no observed change, not proof of zero writes; the existing zero-write regression stays in the core suite.
- **Scenarios.** programme alone, Watchlist alone, the three routes at once (a page load) and two copies of the three (6 requests, comparable to the first measurement). Three rounds each.

```bash
AIR764_FANOUT=e6 AIR764_COHORT_DUMP=/path/e6 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 3
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 3 --profile
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 3 --settle
```

## Heap (unprofiled runs)

`Runtime.getHeapUsage`, MiB. A fresh isolate is 28.2 used / about 31.8 committed. These are sampled values: a floor of the true peak, taken as far apart as a synchronous request lasts (longest gap in brackets). No forced GC; external and ArrayBuffer memory is not observed. Local workerd enforces no memory cap; the documented isolate limit of 128 MB is cited from `docs/runbooks/discovery-ledger.md` and was not re-read from Cloudflare. Committed heap at six overlapping requests is not a reliable limit proxy (legacy also reaches about 110-114 there).

| fixture | scenario | canonical used / committed | canonical samples (longest gap ms) | legacy used / committed | legacy samples (longest gap ms) |
| --- | --- | ---: | --- | ---: | --- |
| control | programme alone | 49.5 / 69.9 | 6 (974) | 41.4 / 52.3 | 6 (423) |
| control | watchlist alone | 40.4 / 68.6 | 6 (929) | 39.6 / 48.0 | 6 (467) |
| control | three at once | 76.6 / 109.4 | 9 (1208) | 53.3 / 74.0 | 9 (531) |
| control | three at once ×2 (6 requests) | 75.0 / 122.9 | 9 (2997) | 68.8 / 109.4 | 9 (1558) |
| e6 | programme alone | 63.9 / 109.8 | 6 (1597) | 41.4 / 52.3 | 6 (433) |
| e6 | watchlist alone | 55.8 / 93.5 | 6 (1297) | 36.2 / 46.8 | 6 (423) |
| e6 | three at once | 82.5 / 119.4 | 10 (1414) | 53.2 / 74.0 | 9 (552) |
| e6 | three at once ×2 (6 requests) | 102.7 / 147.1 | 15 (3720) | 72.4 / 114.3 | 10 (1764) |
| dense50 | programme alone | 97.1 / 144.9 | 7 (2171) | 41.4 / 52.3 | 6 (580) |
| dense50 | watchlist alone | 73.1 / 126.2 | 5 (2077) | 39.7 / 47.7 | 6 (502) |
| dense50 | three at once | 107.0 / 174.7 | 12 (2137) | 53.5 / 74.5 | 10 (767) |
| dense50 | three at once ×2 (6 requests) | 103.0 / 179.0 | 15 (5474) | 73.5 / 113.1 | 9 (1372) |

| fixture | mode | route | bytes | latency ms (min–max over 3 rounds) |
| --- | --- | --- | ---: | ---: |
| control | canonical | `/api/programme` | 775,639 | 812–965 |
| control | canonical | `/api/watchlist` | 750,496 | 792–920 |
| control | legacy | `/api/programme` | 681,480 | 325–418 |
| control | legacy | `/api/watchlist` | 656,761 | 340–462 |
| e6 | canonical | `/api/programme` | 4,007,669 | 1117–1594 |
| e6 | canonical | `/api/watchlist` | 2,511,361 | 1121–1282 |
| e6 | legacy | `/api/programme` | 681,480 | 334–435 |
| e6 | legacy | `/api/watchlist` | 656,761 | 343–427 |
| dense50 | canonical | `/api/programme` | 10,005,028 | 2013–2150 |
| dense50 | canonical | `/api/watchlist` | 5,931,021 | 1910–2054 |
| dense50 | legacy | `/api/programme` | 681,480 | 522–590 |
| dense50 | legacy | `/api/watchlist` | 656,761 | 449–512 |


Legacy is flat across fixtures; canonical grows with credits per Film. Programme alone: 49.5 / 63.9 / 97.1 MiB used (control / e6 / dense50) against 41.4 legacy.

## Settle

After the last round, 20 heap reads at 250 ms with no request. Canonical programme, `control`: used stays 49.5 (committed 69.4). `dense50`: peak 98 / 144.2, then 75.8 used flat with 143.2 committed. V8 collected once at the request tail and not again in the window. This is an upper bound including uncollected garbage, not a retained-set measurement.

## Attribution (sampling profiler)

`HeapProfiler.startSampling` (interval 4,096 B, including objects collected by minor and major GC) through the wrangler inspector. It measures allocation volume per request, not retained heap, and must not be compared with the used/committed figures above. Frames lose their parent after an `await`, so work such as D1 result decoding that continues after an await is classified under "rest of the route"; the origin table is more reliable than the phase table. Profiled peak heaps are not used as results. Instrumentation cost: wall time per round is similar with and without the profiler (canonical programme control 987/905 vs 980/835/825 ms, e6 1457/1329 vs 1618/1164/1134, dense50 2262/2237 vs 2191/2047/2073); legacy runs 1.3-1.5 times slower profiled.

### programme
| phase (MiB per request) | control can | control leg | e6 can | e6 leg | dense50 can | dense50 leg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| credit batches (D1 result rows of CREDIT_SELECTION_SQL) | 27.9 | 0 | 27.9 | 0 | 27.8 | 0 |
| rest of the route (not under the cast read) | 24.9 | 19.3 | 44.7 | 19.5 | 81.8 | 19.5 |
| other cast phases (maps, claims, redirects, rechecks) | 4.8 | 0.0 | 7.8 | 0.0 | 12.6 | 0.0 |
| identity proofs (catalogFilmIdentityProofs, run twice) | 4.7 | 1.6 | 4.6 | 1.6 | 4.7 | 1.5 |
| serialization and response (JSON) | 4.1 | 2.0 | 8.2 | 2.0 | 16.6 | 1.9 |
| cast projection (names, per-film view) | 3.5 | 0 | 20.4 | 0 | 52.5 | 0 |
| **total sampled allocation per round** | 69.9 | 22.9 | 113.6 | 23.1 | 196.1 | 22.9 |

| origin (MiB per round) | control can | control leg | e6 can | e6 leg | dense50 can | dense50 leg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| D1 binding result decoding (workerd d1-api) | 28.3 | 4.4 | 39.4 | 4.4 | 60.9 | 4.3 |
| runtime and builtins (V8, join, JSON, native) | 24.7 | 8.4 | 34.7 | 8.3 | 50.7 | 8.1 |
| application code (bundle) | 16.9 | 10.2 | 39.5 | 10.4 | 84.6 | 10.5 |

### all-concurrent
| phase (MiB per request) | e6 can | dense50 can |
| --- | ---: | ---: |
| rest of the route (not under the cast read) | 93.5 | 161.5 |
| credit batches (D1 result rows of CREDIT_SELECTION_SQL) | 55.6 | 55.6 |
| cast projection (names, per-film view) | 40.9 | 107.1 |
| serialization and response (JSON) | 18.2 | 34.9 |
| other cast phases (maps, claims, redirects, rechecks) | 15.2 | 24.3 |
| identity proofs (catalogFilmIdentityProofs, run twice) | 9.4 | 9.6 |
| **total sampled allocation per round** | 232.9 | 393.0 |

| origin (MiB per round) | e6 can | dense50 can |
| --- | ---: | ---: |
| D1 binding result decoding (workerd d1-api) | 82.5 | 125.6 |
| application code (bundle) | 80.9 | 164.7 |
| runtime and builtins (V8, join, JSON, native) | 69.5 | 102.7 |


Linear fit of canonical programme allocation over credit rows: about 41.7 MiB fixed plus about 2.4 KB per credit row (control to e6 2.40 KB, e6 to dense50 2.44 KB). Legacy allocates 22.9-23.1 MiB per request independent of the fixture.

## Reading

1. **A fixed part, about 28 MiB per request** (about 56 per programme plus Watchlist page load): D1 result decoding for the per-Film `CREDIT_SELECTION_SQL` batches. It does not move with credits (27.9 / 27.9 / 27.8). It follows the 1,102 Films times the statement text of about 8.5 KB (the d1 binding `_send` about 19 MiB plus `join` about 9 MiB), a per-statement payload cost, transient.
2. **A part proportional to credit rows**, about 2.4 KB allocated per row: result decoding, `canonicalCreditName` and `projectCastRows` (about 23 and 14 MiB self at `dense50`), and the response (4.0 MB for `e6` and 10.0 MB for `dense50` on programme against 0.68 MB legacy), serialization 4 / 8 / 17 MiB.
3. Latency follows: canonical programme 0.8-1.0 s / 1.1-1.6 s / 2.0-2.2 s against legacy 0.3-0.6 s.

Hotspot confirmed in these two parts. A safe margin against the documented 128 MB limit is **not proven**: `e6` three at once reaches 82.5 used / 119.4 committed and with six overlapping requests 102.7 / 147.1 sampled; `dense50` 107.0 / 174.7. Nor is a breach proven, because the measure is a floor, local workerd has no cap and the densities are modelled. Readiness stays open.

## Options (not implemented)

Each needs its own offline A/B and, where it changes caps or response shape, an owner decision. No production reader, cap or registry changed here.

- Keep the batch statement text from being repeated per Film (the fixed 28 MiB); a schema-level view or function would need a migration, and AIR-946 already rejected the set-statement variant on VM steps.
- Narrow the per-row columns and name-fact payload decoded per credit.
- Lower or paginate the cast cap or the embedded list (product decision).
- Reduce the response size (shape decision).

## Limits

Modelled densities; one local machine; sampled heap is a floor; the profiler measures volume; async-stack loss in the phase table; no forced GC and no external memory; three rounds per run; the strict config differs from production by the substitutions above; `main` moves on.
