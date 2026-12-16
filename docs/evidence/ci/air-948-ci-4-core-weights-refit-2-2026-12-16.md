# AIR-948 CI-4: second refit of `tests/support/core-weights.json` (hold-out)

16 Dec 2026. Offline, data-only. Built on `ec94e55`. No production read or write, no test, runtime, classification, runner, timeout or workflow change. Only `tests/support/core-weights.json` and this note change. A weight only orders and balances the three core shards; every core file still runs exactly once.

## Data

Green CI/CD runs of `main` after [#1660](https://github.com/vladimino/iptv-watchlist/pull/1660), per-file `ok <file> (<s>s)` lines of the three Test jobs:

| Role | Run | Commit |
| --- | --- | --- |
| fit | 49810660831 | a54d9653 |
| fit | 49822109011 | 46109b3f |
| fit | 49823470259 | 0c08cb3f |
| hold-out | 49825378884 | 2111a497 |
| hold-out | 49832345335 | ec94e556 |

The runs of b56c54c6 and cbeb0317 were left out: they predate #1660, so the time of `film-search-r2-harness.mjs` there is stale. The new weight of a file is its mean CI file time over the fit runs (rounded, entries below 2 s dropped). The weights of the serial-only files (`local-dev-smoke.mjs` 32, `sqlite-session-semantics.mjs` 38, `run-tests-runner.mjs` 20) are kept as before.

## Result of the model

The model plans the three shards of the current tree with the old and with the new weights and sums the measured file times of each run per shard (seconds of summed file time, not wall time; six files run in parallel):

| Run | Set | Old shards | Old max / spread | New shards | New max / spread |
| --- | --- | --- | --- | --- | --- |
| 49823470259 | fit | 2417/1495/2330 | 2417 / 922 | 2075/2100/2068 | 2100 / 32 |
| 49822109011 | fit | 1929/1952/1475 | 1952 / 477 | 1750/1806/1799 | 1806 / 56 |
| 49810660831 | fit | 1439/2165/1834 | 2165 / 726 | 1746/1810/1882 | 1882 / 136 |
| 49825378884 | hold-out | 1515/1882/1812 | 1882 / 367 | 1683/1737/1790 | 1790 / 107 |
| 49832345335 | hold-out | 1537/1705/1380 | 1705 / 325 | 1520/1546/1558 | 1558 / 38 |

Mean maximum: fit 2178 to 1930 s (-11 %), hold-out 1794 to 1674 s (-6.7 %). Mean spread between the shards: hold-out 346 to 73 s.

The file set: 571 entries before, 590 after (25 added, 6 removed, 374 changed). The largest moves follow the earlier slices: `identity-evidence-family-b-import-runner.mjs` 37 to 17 (slice 6), `film-search-r2-harness.mjs` 77 to 47 (slice 7). `historical-inferred-claim-scope.mjs` went from 29 to 60 in the CI data despite its short direct time; it is a candidate for the next audit, not changed here.

The plan of `planTests` still covers the 960 core files exactly once over the three shards (316, 323 and 321 files). `node tests/test-classification.mjs` and `node tests/run-tests-runner.mjs` pass.

## Limits

- Three fit runs and two hold-out runs; file times include contention, and the old and new plans see different neighbours, so the model is not a wall-time forecast.
- No claim about the real Run tests time: the effect is measured on the next green main runs after the merge (CI-4 acceptance).
- The target of 180 s per shard is not reached by weights alone; the remaining cost is the weight of the heaviest single files (see audit 7).
