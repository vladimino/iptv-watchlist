# AIR-764 — offline peak-memory measurement of the canonical Person readers in workerd

16 Dec 2026. **Historical:** the matrix was captured on `main` 30dc31a (schema 81). `main` has moved since (build changes, migration 0082). This is not proof for the current production gate and the matrix was not rerun because `main` moved. The current-main remeasurement is [18 Dec 2026](air-764-peak-memory-workerd-2026-12-18.md). Offline. Synthetic data only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. `person_reader.ready` stays false. This is not production acceptance.

## What was run

The bundle at `main` 30dc31a (`npm run build`, `dist/server/index.js`) ran under `wrangler dev --local` (wrangler 4.151.1, workerd 1.20261012.1, `compatibility_date` 2026-10-18, Node v22.23.5). Its heap was read with the inspector call `Runtime.getHeapUsage` while the routes ran. The harness is `scripts/cohort-memory-workerd.mjs`, built on the pattern of `scripts/footer-memory-workerd.mjs`.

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

No state change was observed. Before and after each run the harness compared 269 user tables of the local D1 database (row count and content hash) and the R2 object index (key, etag, size, version); none changed. This is net state, not a trace of write operations. Wrangler's own bookkeeping files are not compared.

## Measurement boundary

This is a real local worker on the cohort. It is **not** the deployed entry or configuration:

- It runs `dist/server/index.js`. `wrangler.jsonc` deploys `dist/server/workflow-entry.js`, which wraps the same fetch handler and adds the Workflow classes; the Workflow code is not loaded here.
- Vars are only `TMDB_API_READ_ACCESS_TOKEN=t` and `EPG_CHECKPOINT_DB_OPTIONAL=standin`. The production `PREDICTION_DB_REQUIRED` and `RATINGS_DB_REQUIRED` vars are not set, and no production bindings, Access, secrets or cron exist.
- The fixture is low-cardinality on purpose: four Persons and two credits per Film (a director and an actor), plus twelve extra actor credits on one Film. A production list has many distinct holders per list, so the per-Film cast, name and proof fan-out here is smaller than a production list would produce. The numbers say nothing about a representative fan-out.
- workerd 1.20261012.1; the bundle digest was not recorded in the matrix runs. The harness now prints `bundleSha256` and `workerd`. `bundleSha256` is the digest of `dist/server/index.js`, which the `--config standin` entry served in that matrix; the strict entry `dist/server/workflow-entry.js` has its own digest, recorded by the later [attribution slice](air-764-memory-attribution-workerd-2026-12-16.md) as `entryDigest` next to `bundleDigests`.

## Raw per-case summaries (the ten matrix runs)

Captured by the first version of the harness. That version only reported status, JSON parse and the id and cast hashes; it did not assert them, it did not check the exact cast against an oracle, a rejected request did not fail the run, and its state comparison could have passed on an empty inventory. The recorded values were read from its output afterwards. The hashes below are the ones it recorded. The smoke run below uses the corrected harness. All ten runs compared 269 user tables of local D1 plus the R2 index; none changed.

| mode | scenario | heap samples | longest gap, ms | responses |
| --- | --- | ---: | ---: | --- |
| canonical | programme | 10 | 947 | 5 × 200 |
| canonical | watchlist | 10 | 862 | 5 × 200 |
| canonical | finds | 10 | 284 | 5 × 200 |
| canonical | all-concurrent | 13 | 1,733 | 15 × 200 |
| canonical | all-concurrent ×2 | 18 | 2,908 | 30 × 200 |
| legacy | programme | 10 | 392 | 5 × 200 |
| legacy | watchlist | 10 | 346 | 5 × 200 |
| legacy | finds | 10 | 256 | 5 × 200 |
| legacy | all-concurrent | 15 | 596 | 15 × 200 |
| legacy | all-concurrent ×2 | 16 | 1,343 | 30 × 200 |

Per route (the same hashes in every round and every copy of a case):

| mode | scenario | route | films | bytes | ids hash | cast hash | latency ms |
| --- | --- | --- | ---: | ---: | --- | --- | ---: |
| canonical | programme | `/api/programme` | 1102 | 775,639 | `5686f8c192b1` | `568b1f62daa3` | 738–938 |
| canonical | watchlist | `/api/watchlist` | 1102 | 750,496 | `5686f8c192b1` | `568b1f62daa3` | 732–852 |
| canonical | finds | `/api/catalog/available` | 1 | 1,549 | `f087396451b2` | `d9715805b892` | 183–286 |
| canonical | all-concurrent | `/api/programme` | 1102 | 775,639 | `5686f8c192b1` | `568b1f62daa3` | 792–1742 |
| canonical | all-concurrent | `/api/watchlist` | 1102 | 750,496 | `5686f8c192b1` | `568b1f62daa3` | 1677–1919 |
| canonical | all-concurrent | `/api/catalog/available` | 1 | 1,549 | `f087396451b2` | `d9715805b892` | 475–1292 |
| canonical | all-concurrent ×2 | `/api/programme` | 1102 | 775,639 | `5686f8c192b1` | `568b1f62daa3` | 685–2990 |
| canonical | all-concurrent ×2 | `/api/watchlist` | 1102 | 750,496 | `5686f8c192b1` | `568b1f62daa3` | 2724–2973 |
| canonical | all-concurrent ×2 | `/api/catalog/available` | 1 | 1,549 | `f087396451b2` | `d9715805b892` | 843–1434 |
| legacy | programme | `/api/programme` | 1102 | 681,480 | `5686f8c192b1` | `1fdd492e1dc5` | 291–387 |
| legacy | watchlist | `/api/watchlist` | 1102 | 656,761 | `5686f8c192b1` | `1fdd492e1dc5` | 271–340 |
| legacy | finds | `/api/catalog/available` | 1 | 1,443 | `f087396451b2` | `08786afe0eaa` | 149–258 |
| legacy | all-concurrent | `/api/programme` | 1102 | 681,480 | `5686f8c192b1` | `1fdd492e1dc5` | 330–518 |
| legacy | all-concurrent | `/api/watchlist` | 1102 | 656,761 | `5686f8c192b1` | `1fdd492e1dc5` | 815–1110 |
| legacy | all-concurrent | `/api/catalog/available` | 1 | 1,443 | `f087396451b2` | `08786afe0eaa` | 611–897 |
| legacy | all-concurrent ×2 | `/api/programme` | 1102 | 681,480 | `5686f8c192b1` | `1fdd492e1dc5` | 341–1566 |
| legacy | all-concurrent ×2 | `/api/watchlist` | 1102 | 656,761 | `5686f8c192b1` | `1fdd492e1dc5` | 1295–1558 |
| legacy | all-concurrent ×2 | `/api/catalog/available` | 1 | 1,443 | `f087396451b2` | `08786afe0eaa` | 663–1048 |

## Corrected harness and smoke

`scripts/cohort-memory-workerd.mjs` now exits non-zero with `INVALID EVIDENCE` or `ok:false` unless: every `sqlite3` call succeeds without stderr; the local D1 is exactly one database holding the required tables and the cohort's credit table; the local R2 index is exactly one file holding every dumped object; the fingerprint is stable before any request; the fresh isolate and every round give a valid heap sample; each response is 200, parses, and matches the oracle of the cohort case in `tests/watchlist-routes.mjs` (exact id list, `c0` and `c1001` cast, and the `tmdb_91` Finds offer, per mode); every returned result is a 200 that parsed and passed the oracle, and a rejected request counts as a failure; the response count is the expected one; every round has at least one valid heap sample (finite, positive, committed not below used) and none invalid; per route the ids hash and the cast hash are one value across every response; `--rounds`, `--concurrent` and the ports are valid; and the final state equals the initial state. The predicate is `scripts/cohort-memory-validation.mjs`, tested by the core file `tests/cohort-memory-harness-validation.mjs` with failed evidence (rejected fetch, non-200, unparsed body, off-oracle cast, missing response, a round without a valid sample, an invalid sample, unstable hashes, invalid arguments). The result field is `noObservedStateChange`: net hashes of the final state cannot exclude a write that was reverted or transient. Zero write calls are proved separately by the stand-in test (`written: 0`, `bucketWrites: 0`).

Negative checks on the corrected harness: an R2 dump of `{}` exits 1 (`expected exactly one local R2 index file, found 0`); a copy of the canonical database with a changed name for `person:d0` exits 1 with `/api/programme: c0 cast differs from the oracle`.

Smoke on the merged head (`main` with migration 0082, bundle `5974ca1252bf0020`, workerd 1.20261012.1, 270 D1 tables, 6 R2 objects), three rounds each, both `ok:true`, no state change: canonical all three at once peaks 75.6 MiB used / 107.6 committed on 9 samples (no missed sample); legacy programme alone 41.2 / 52.5 on 6 samples. The merged head is a different bundle, so these two figures are a smoke of the corrected harness and are not compared with the matrix. After the second review the predicate was tightened as above; a further smoke on the final harness (canonical, three at once, three rounds) is `ok:true` with 3, 3 and 3 valid samples per round, no state change, 81.3 MiB used / 113.4 committed. The two negative runs and `--rounds 0` exit 1 on the final harness.

## What this does and does not show

- Canonical costs more than legacy on the same cohort: about +20 MiB used and +29 MiB committed on the programme route alone, and about +17 MiB used and +10 MiB committed when the three routes run at once.
- The highest committed figure, 128.8 MiB, is with six overlapping requests on canonical. It is close to the documented Workers isolate memory limit of 128 MB (also cited in `docs/runbooks/discovery-ledger.md`; not re-read from Cloudflare in this slice). It is not a measurement against that limit: local workerd enforces no cap, and committed includes memory V8 has not yet returned.
- The inspector cannot force a garbage collection in this workerd, so `used` includes garbage V8 had not collected. The sampled value is a floor of the true peak, not a ceiling: a request runs synchronously for most of its length, the inspector answers only between turns of the isolate's event loop, and the longest gap between samples is the same size as a request (up to 2.9 s with six requests). The true peak inside a request is unobserved.
- Not observed: external memory, `ArrayBuffer` memory, total isolate accounting, and the retained heap after a forced GC. The figures compare modes and concurrency on one pinned bundle; they are not a production peak.
- No threshold was invented, and no production acceptance is declared from sampled heap. The peak-memory gate stays open.

## Open follow-up (for owner review)

The evidence does not prove that canonical programme and watchlist fit the isolate limit under production concurrency, and it does not prove that they do not. Proposed order, each separate from this slice:

1. Improve the offline instrument first: a representative fixture with many distinct holders and realistic credit fan-out, run on the current bundled `workflow-entry.js` with strict local D1 and R2 configuration (the production vars), and an in-request measure finer than the inspector heap (a V8 sampling heap profile, or an allocation counter under `--expose-gc` in Node as a proxy). Quantify where the extra canonical heap comes from before any redesign.
2. Only if that points at the reader, a reader change with its own plan, for example holding less per-Film state while the 0.75–0.78 MB body is built. Nothing here attributes the extra heap.
3. A production observation of isolate memory is not a prerequisite to activation: it would follow activation. It can be considered only after independently justified readiness and an explicit owner GO, never as a shortcut.

G8 stays with the Predictions stream. Nothing here changes a writer, a reader, a cap or the registry readiness.
