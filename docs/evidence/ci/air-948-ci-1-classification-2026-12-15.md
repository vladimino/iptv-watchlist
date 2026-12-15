# AIR-948 CI-1: classification and the obvious nightly moves (15 Dec 2026)

**Captured:** 2026-12-15 UTC. **Method:** registry and runner changes checked by `node tests/test-classification.mjs` and `node tests/run-tests-runner.mjs`, plus the focused files named below. No Worker, R2, D1, Cloudflare or production call. This record does not claim a GitHub run of the regrouped nightly workflow; that file runs only from the default branch. Shard wall times before and after the later slices are CI-4.

The card's baseline audit (main `495a7b79`, 919 core + 13 split, nightly 27 + 13) is the reason for the moves. Counts below are the registry after this slice, not a new timing audit.

## Rule

Every non-functional and split entry names `kind` in `scripts/test-classification.mjs`. There is no inference. Legal pairs are non-functional with `mutation`, `performance` or `rehearsal`, and split with `performance`. A split file gates its measurement with `nonFunctional`. A wholly non-functional file runs as itself.

The core-path guard matches five line shapes: a runner wall-clock assertion, a heap comparison (`heap < heap` or `livePeakHeapMB<=`), `global.gc()`, `spawnSync(process.execPath,['--expose-gc'`, and a mutant child loop (`READINESS_CLASSES_MUTANT`, `mutant survived`, `runMutationPart(`, `for(const mutant of`). A `heapUsed>0` presence check does not match. It scans core files and the ungated text of split files. It does not parse JavaScript and does not detect an arbitrary expensive workload. `catalog-available-retention.mjs` is the one recorded exception: it already re-executes under `--expose-gc` for a WeakRef lifetime check, and moving it belongs to CI-2.

The nightly upload step uses `if: always()`. That runs when the test step finishes or times out. It does not create a report if the job is killed before the runner writes `IPTV_TEST_REPORT`.

## Before to after

| File | Before | After | What core still proves |
| --- | --- | --- | --- |
| `canonical-readiness-classes.mjs` | core, including 15 mutant child processes | core, real module only | the same `check()` on the real module |
| `canonical-readiness-classes-mutation.mjs` | (inside the core file) | nightly `mutation` | — |
| `prediction-p0-harness.mjs` | core, including the oracle mutant list | core, harness contract | determinism, matrix, undelivered capabilities, thrown adapter |
| `prediction-p0-harness-mutation.mjs` | (inside the harness) | nightly `mutation` | — |
| `prediction-model-input.mjs` | core, including 3 wrong adapters | core, passing adapter | rows 23–25 pass on the real adapter |
| `prediction-model-input-mutation.mjs` | (inside the core file) | nightly `mutation` | — |
| `film-prediction-selection-predicate.mjs` | core, 3,000 real databases | nightly `rehearsal` | twelve-Film sample of the same predicate in `film-prediction-selection.mjs` |
| `personal-g1-admitted-tree.mjs` | core, re-runs candidate and window on a scratch tree | nightly `rehearsal` | admitted bytes, carrier retirement and the window contract in `personal-g1-candidate.mjs` and `personal-g1-window.mjs` |
| `catalog-available-field-bytes.mjs` | core, 14,653 admissions and forced GC | core, four admissions | route response equivalence. The production measurement is `catalog-available-field-bytes-production.mjs` (nightly `performance`), via `catalog-available-field-bytes-lib.mjs` |

No assertion was deleted. Thresholds were not raised.

## Nightly groups

`.github/workflows/nonfunctional-tests.yml` is three jobs with `fail-fast: false`: `mutation` (`--jobs 3 --continue-on-failure`), `performance` and `rehearsal` (`--jobs 1 --continue-on-failure --isolate-measurements`). The test step times out at 80 minutes inside a 90-minute job so the report upload still runs. A failed file fails its group and does not skip the other files of that group. No group is a deploy gate.

CI-2 (heavy splits and real waits) and CI-3 (historical rehearsals) are not in this slice. `tests/support/core-weights.json` is unchanged until CI-4 measures the new core suite.

## Moved paths, run on 15 Dec 2026

Offline, no production call. Each command exited 0.

| Command | Result |
| --- | --- |
| `node tests/film-prediction-selection-predicate.mjs` | `P0 predicate sweep on the real planner: pass` (11:20:15–11:21:09 UTC) |
| `node tests/personal-g1-admitted-tree.mjs` | `personal g1 admitted tree: ok` (11:21:09–11:21:26 UTC) |
| `node tests/catalog-available-field-bytes-production.mjs` | 14,653 rows; payload 27,854,424 bytes / heap 120,159,768; fields 20,615,842 bytes / heap 86,743,272; `production films 3` (11:21:26–11:21:30 UTC) |

`node tests/test-classification.mjs` and `node tests/run-tests-runner.mjs` passed after the review fixes, including the kind partition and the continue-on-failure report (failed files, empty `notStarted`, timeout named).
