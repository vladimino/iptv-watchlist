# AIR-764 — offline memory attribution of the canonical Person readers in workerd

16 Dec 2026. Offline. Synthetic data only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. `person_reader.ready` stays false. The peak-memory gate stays open and G8 stays with Predictions. This is not production acceptance and the fan-out densities below are modelled, not production densities.

Dated 16 Dec 2026. The unprofiled matrix (24 runs) and the settle runs were captured on `main` 73fec0e; their recorded digest `af7b4cc82db5f480` is the digest of `dist/server/index.js` only. The served entry `dist/server/workflow-entry.js` imports it, and **its own digest was not recorded** for those runs. The 8 profiled runs were captured with the repaired harness after merging `main` (13 commits ahead of 73fec0e, including build and Enrichment changes) and rebuilding: entry `dist/server/workflow-entry.js` digest `176aec395ea50bad`, `dist/server/index.js` digest `4514b76d1340d220` (prefixes of sha256). Common: wrangler 4.151.1, workerd 1.20261012.1, `compatibility_date` 2026-10-18 (the `wrangler.jsonc` value), Node v22.23.5, strict config. The unprofiled and profiled sets therefore describe different builds of the reader's neighbourhood; the numbers are not a description of current `main`, and the matrix was not rerun.

## Question

The [first measurement](air-764-peak-memory-workerd-2026-12-16.md) showed the canonical readers above the legacy ones on the low-cardinality cohort, but not why, and not how the cost grows with credits per Film. This slice attributes it.

## What was run

- **Entry and config.** `--config strict` (default) derives a config from `wrangler.jsonc`: main `dist/server/workflow-entry.js`, the six Workflow bindings, `PREDICTION_DB_REQUIRED=on`, `RATINGS_DB_REQUIRED=on`, the limits. Offline substitutions only: local D1 and R2 ids, the `ai` binding, cron triggers and version metadata dropped, a dummy `TMDB_API_READ_ACCESS_TOKEN`. One local data preparation: the cohort DB carries the EPG checkpoint marker `r2`, which in strict mode returns 502 `epg_checkpoint_unavailable`, so a copy of the fixture gets `epg_checkpoint_authority` set to `d1`, generation 1 (checked as one changed row). No stand-in bypass is used. Other authority markers are as the cohort case builds them.
- **Fixtures** (1,100 generated cohort Films `c0`..`c1099`, stored in D1 as `film:tmdb:1000`..`2099`; the routes list 1,102 entries because `w1` and `new1` come with the Watchlist, and the Finds list is the one offer `tmdb_91`; the roster of four Persons `d0`, `d1`, `a0`, `a1` belongs to `control` and to the Finds offer. Same fixture for canonical and legacy, one fixture per run, exact oracle on every route of every run):
  - `control`: the cohort of the first measurement (1,100 cohort Films, about 2 credits per Film, the 4 roster Persons; 2,214 credit rows in the database including the Finds offer's and Film `c1`'s twelve extra).
  - `e6`: modelled on the E6 evidence of AIR-465 (391 Watchlist Films, 8,600 credit rows, 6,452 distinct Persons, about 75% new Persons, lists of 11-26 credits, 30 Films at the 50-credit unit cap). Credits per Film 11-26 (median 19, mean 18.5), 20,354 credit rows (1,467 director, 18,887 actor), 15,269 distinct holders, Person records and name facts.
  - `dense50`: an upper density consistent with the 50-credit unit cap of the same evidence: 50 credits per Film (2 directors, 48 actors), 55,000 credit rows, 41,262 holders. AIR-686 measures 11.2 credits per Film globally (116,114 on 10,383 Films), so `dense50` is a stress level, not a typical Film.
  - Every fourth credit slot reuses an earlier Person, so about 75% of slots are new Persons. The `CAST_CAP` of 200 per role is never reached and the read batch is 8 Films.
  - Fan-out is generated at insert time by `tests/support/cohort-fanout.mjs` (`AIR764_FANOUT=control|e6|dense50` on the cohort case), because the schema triggers refuse deleting Person records and require the Film-Person authority marker open for inserts. Its pure shape is pinned by `tests/cohort-fanout.mjs`.
- **Oracle.** The harness refuses to start without a valid `oracle.json` (`--legacy-control-dump` accepts a #1638 control dump that has none): a recognized kind, and for `e6` and `dense50` stats plus the exact canonical cast of all 1,100 cohort Films `c0`..`c1099` with non-empty director and actor entries and stats consistent with the cast; the stats are also compared with the prepared local D1 (cohort credit rows, director and actor credits, distinct holders). A missing, truncated or malformed oracle is a refusal, not a skipped comparison. Every cohort Film is compared to the exact expected cast of the fixture (canonical: id, display name, holder, original name per credit in order; legacy: the stored cast; Finds offer `tmdb_91`). Exclusions, explicitly: in canonical `control` the cast of `c1` is not compared (the cohort case gives it twelve more actor credits; its id and the hash stability are still checked); `w1` and `new1` are in the route id list, which is pinned, but their casts are not compared in any mode or fixture. Negative checks: a tampered alias in a copy of `e6` exits 1 (first differing Film `c0`); a truncated oracle (1,000 of 1,100 Films) is refused before anything starts; a missing `oracle.json` is refused; one credit row deleted from the local D1 copy is refused on the count check (20,353 vs 20,354). `tests/cohort-memory-harness-validation.mjs` pins the pure validators, including `validateOracle`, `validateFixtureCounts`, `validateProfile` and CDP error answers (a CDP error object on `HeapProfiler.enable`, `startSampling` or `stopSampling`, or an empty profile, fails the run). `AIR764_FANOUT=e6|dense50` without `AIR764_COHORT_DUMP` is refused by the cohort case.
- **Net state.** All 24 unprofiled and 8 profiled runs (the profiled runs on the repaired harness): `ok:true` and `noObservedStateChange:true` (270 D1 tables and the R2 object index compared before and after). That is no observed change, not proof of zero writes; the existing zero-write regression stays in the core suite.
- **Scenarios.** programme alone, Watchlist alone, the three routes at once (a page load) and two copies of the three (6 requests, comparable to the first measurement). Three rounds each for the unprofiled matrix, two for the profiled runs.

```bash
AIR764_FANOUT=e6 AIR764_COHORT_DUMP=/path/e6 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 3
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 3 --profile
node scripts/cohort-memory-workerd.mjs --dump /path/e6 --config strict --mode canonical --scenario programme --rounds 3 --settle
```

Compact per-case summaries (24 unprofiled, 8 profiled, 2 settle: statuses, round counts, valid and missed samples, route bytes, hashes and latency, D1 table and R2 index inventory, digests, attribution top frames) are in [the cases file](air-764-memory-attribution-workerd-2026-12-16.cases.json). Limitation: the unprofiled runs recorded the `index.js` digest only.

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

**Cases.** 8 profiled runs of the repaired harness, all `ok:true` and `noObservedStateChange:true`, 2 rounds each: canonical and legacy programme alone on `control`, `e6` and `dense50` (6 runs), and canonical three-routes-at-once on `e6` and `dense50` (2 runs). Their summaries are in the [per-case JSON](air-764-memory-attribution-workerd-2026-12-16.cases.json). The sampling profile covers all rounds of a run; every figure below is that total divided by the rounds (and, where stated, a group of three requests is one round).

`HeapProfiler.startSampling` (interval 4,096 B, including objects collected by minor and major GC) through the wrangler inspector. It measures allocation **volume** per request, not retained heap, not peak and not reclaimable memory, and must not be compared with the used/committed figures above: 28 MiB allocated over a request does not mean 28 MiB held at once. Frames lose their parent after an `await`, so work that continues after an await (such as D1 result decoding) is classified under "rest of the route"; the origin table is more reliable than the phase table. Profiled peak heaps are not used as results. Instrumentation cost: wall time per round is similar with and without the profiler (canonical programme control 987/905 vs 980/835/825 ms, e6 1457/1329 vs 1618/1164/1134, dense50 2262/2237 vs 2191/2047/2073; first-matrix profile runs); legacy runs 1.3-1.5 times slower profiled.

The phase named "readBatch called under catalogEmbeddedCast" is a call-path bucket: a sampled allocation whose stack holds both `catalogEmbeddedCast` and a function named `readBatch`. `readBatch` is a helper shared with other modules (for example `src/film-person-authority.js`); a `readBatch` stack outside `catalogEmbeddedCast` is reported separately (0.1 MiB, so the bucket is not polluted by other callers). The bucket says where allocation happened, not why.

**Programme alone** (`/api/programme`, profiled 2 rounds, MiB allocated per request = sampled total divided by 2 rounds)
| phase (MiB per request) | control can | control leg | e6 can | e6 leg | dense50 can | dense50 leg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| readBatch called under catalogEmbeddedCast (credit call site, allocation volume) | 27.6 | 0 | 27.8 | 0 | 27.8 | 0 |
| rest of the route (not under the cast read) | 25.0 | 19.0 | 44.5 | 19.5 | 81.9 | 19.1 |
| identity proofs (catalogFilmIdentityProofs, run twice) | 4.8 | 1.6 | 4.7 | 1.6 | 4.7 | 1.5 |
| other cast phases (maps, claims, redirects, rechecks) | 4.7 | 0.0 | 7.9 | 0.0 | 12.8 | 0.0 |
| serialization and response (JSON) | 4.0 | 2.0 | 8.4 | 2.0 | 16.8 | 2.0 |
| cast projection (names, per-film view) | 3.5 | 0 | 20.4 | 0 | 52.0 | 0 |
| readBatch outside catalogEmbeddedCast (shared helper) | 0.1 | 0 | 0.1 | 0 | 0.1 | 0 |
| **total sampled allocation** | 69.8 | 22.6 | 113.9 | 23.1 | 196.2 | 22.7 |

| origin (MiB per request) | control can | control leg | e6 can | e6 leg | dense50 can | dense50 leg |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| D1 binding result decoding (workerd d1-api) | 27.9 | 4.3 | 39.5 | 4.4 | 61.6 | 4.4 |
| runtime and builtins (V8, join, JSON, native) | 25.1 | 8.0 | 35.2 | 8.2 | 50.6 | 7.9 |
| application code (bundle) | 16.7 | 10.3 | 39.2 | 10.6 | 84.0 | 10.4 |

**Three routes at once** (profiled 2 rounds; each figure is the total of the three-request group per round, not per request)
| phase (MiB per round of the 3-request group) | e6 can | dense50 can |
| --- | ---: | ---: |
| rest of the route (not under the cast read) | 94.7 | 161.4 |
| readBatch called under catalogEmbeddedCast (credit call site, allocation volume) | 55.5 | 55.4 |
| cast projection (names, per-film view) | 41.5 | 108.1 |
| serialization and response (JSON) | 18.4 | 35.5 |
| other cast phases (maps, claims, redirects, rechecks) | 15.6 | 25.6 |
| identity proofs (catalogFilmIdentityProofs, run twice) | 9.3 | 9.5 |
| readBatch outside catalogEmbeddedCast (shared helper) | 0.2 | 0.2 |
| **total sampled allocation** | 235.2 | 395.6 |

| origin (MiB per round of the 3-request group) | e6 can | dense50 can |
| --- | ---: | ---: |
| D1 binding result decoding (workerd d1-api) | 82.9 | 126.1 |
| application code (bundle) | 80.5 | 168.0 |
| runtime and builtins (V8, join, JSON, native) | 71.8 | 101.6 |


**Call-site frames under the credit bucket** (canonical programme, per request, all three fixtures within 0.1 MiB): `_send` of the d1 binding (`cloudflare-internal:d1-api`) 18.0-18.1 MiB, `join` 8.9 MiB, everything else under 0.2 MiB. The statement text is 8,501 characters per Film (`CREDIT_SELECTION_SQL`) and the cast read sends one per Film: 1,102 statements, about 9.37 MB, which is 8.9 MiB, the `join` figure. So the bucket is consistent with the statement text being joined and sent, a payload that does not depend on credits. That mechanism is a **hypothesis** supported by these top frames and the arithmetic; the sampler does not prove which statement text a given `join` carries, and the bucket does not move with the number of credit rows (27.6 / 27.8 / 27.8).

**Linear fit.** Canonical programme total allocation per request is 69.8 / 113.9 / 196.2 MiB (control / e6 / dense50) over about 2,214 / 20,354 / 55,000 cohort credit rows (control includes 2 roster credits, e6 20,354 plus those, dense50 55,000). The slope is about 2.4-2.5 KiB per credit row (control to e6 2.49, e6 to dense50 2.43, control to dense50 2.45 KiB). The intercept of about 41.7 MiB is the increment over the legacy reader (about 22.6-23.1 MiB per request, constant across fixtures), not a gross canonical figure: the gross canonical total at the control density is 69.8 MiB. The fit is over three modelled cohorts in which holders, Person records, name facts and the response size all grow with credits, so the slope is a cost per credit row of the whole chain, not an isolated per-credit cost.

## Reading

1. **A part that does not follow credits, about 28 MiB allocated per request** (about 56 for a programme plus Watchlist page load) under the credit call site, dominated by `_send` and `join` frames. It is allocation volume (transient), not a held peak.
2. **A part that follows credit rows**, about 2.4-2.5 KiB allocated per row over the modelled cohorts: D1 result decoding (origin D1 binding 27.9 / 39.5 / 61.6 MiB against 4.3-4.4 legacy), `canonicalCreditName` and `projectCastRows`, and the response (4.0 MB for `e6` and 10.0 MB for `dense50` on programme against 0.68 MB legacy; serialization 4.0 / 8.4 / 16.8 MiB).
3. Latency follows: canonical programme 0.8-1.0 s / 1.1-1.6 s / 2.0-2.2 s against legacy 0.3-0.6 s.

Hotspot confirmed in these two parts. A safe margin against the documented 128 MB limit is **not proven**: `e6` three at once reaches 82.5 used / 119.4 committed and with six overlapping requests 102.7 / 147.1 sampled; `dense50` 107.0 / 174.7. Nor is a breach proven, because the measure is a floor, local workerd has no cap and the densities are modelled. Readiness stays open.

## Options (not implemented)

Each needs its own offline A/B and, where it changes caps or response shape, an owner decision. No production reader, cap or registry changed here.

- Keep the batch statement text from being repeated per Film (the fixed 28 MiB); a schema-level view or function would need a migration, and AIR-946 already rejected the set-statement variant on VM steps.
- Narrow the per-row columns and name-fact payload decoded per credit.
- Lower or paginate the cast cap or the embedded list (product decision).
- Reduce the response size (shape decision).

## Limits

Modelled densities; one local machine; sampled heap is a floor; the profiler measures volume; async-stack loss in the phase table; no forced GC and no external memory; two to three rounds per run; the strict config differs from production by the substitutions above; `main` moves on.
