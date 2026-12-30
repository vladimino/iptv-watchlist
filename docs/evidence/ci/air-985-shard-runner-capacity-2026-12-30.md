# AIR-985: shard, runner and capacity options for the core CI

30 Dec 2026 (UTC). Read-only evidence for [AIR-985](https://trello.com/c/jtFcydBB) (task T3 of the [AIR-669 baseline](air-669-tia-baseline-2026-12-21.md)). Built on `origin/main` `8149da9b`. **No workflow, weight, test, runner or required-check change.** Figures are **measured** unless labelled **Model** or **Estimate**.

## 1. Result

- Core CI is slower than on 21 Dec: mean per-run max shard **544 s** (was 441 s), mean sum **1397 s** (was 1115 s), median pull request feedback **9.5 min** (was 8.1).
- **Recommendation: refit `core-weights.json` and go to four shards, delivered together.** Model: max shard roughly 390 to 405 s instead of 544 s (about -27%), mean feedback about 7.2 to 7.4 min instead of 9.7. Standard runners are free for this public repository (section 7).
- Refitting alone is worth about 40 s (-7%). A larger runner is not available to a personal account (section 7).
- **Safety condition:** the new job must be in the `needs` of `deploy` and in the required checks. Otherwise a failing fourth shard would not stop a production deploy or a merge (section 8).
- The gain is not permanent: the sum of shards grew 25% in nine days. At that pace four shards are back at today's time in about two weeks; at the faster pace since 22 Dec (section 4), in about one.

## 2. Sample and method

- **Timing:** all 130 successful first-attempt pull request runs of `ci.yml` created 30 Dec 00:00 to 18:00 UTC, including the 60 created 11:01 to 17:49. Comparison: the 20 runs listed in the [AIR-984 evidence](air-984-ci-telemetry-2026-12-21.md). Definitions follow [CI telemetry](../../process/ci-telemetry.md).
- **Per-file times:** the `ok <file> (<s>s)` lines of the newest 40 of those runs (12:31 to 17:55 UTC, 120 shard jobs) and of the 20 older runs.
- **Model:** the real `planTests` from `scripts/run-tests.mjs` deals the files; each shard is then replayed with six parallel slots, heaviest weight first, serial-only files last. A file time is split into a file cost and a per-job speed factor (log-additive fit). The maximum is averaged over 8000 draws of independent job speeds.
- **Feedback** in the model is the mean max shard plus 38 s, the measured mean difference between feedback and max shard (setup, build, queue).

The analysis scripts are not committed. The timing rows can be regenerated with `scripts/ci-telemetry.mjs`; the model figures cannot be regenerated from the repository alone.

## 3. Measured state

| Sample | Runs | Mean max | Mean sum | Mean by shard | Feedback median / p90 |
| --- | --- | --- | --- | --- | --- |
| 21 Dec, AIR-984 window (push and PR) | 20 | 441 s | 1115 s | 344 / 376 / 395 | 8.1 / 8.6 min |
| 30 Dec, 11:01 to 17:49 | 60 | 544 s | 1397 s | 459 / 452 / 486 | 9.5 / 10.9 min |
| 30 Dec, 00:00 to 18:00 | 130 | 548 s | 1403 s | 464 / 450 / 489 | 9.6 / 11.0 min |

`ci-telemetry.mjs` at 18:07 UTC gives 549 s, 1408 s and 9m40s because its window is the newest 20 runs, push runs included. No return trigger is met (R1 600 s and 12 min, R2 1600 s). The 21 Dec figures of 432 s and 1133 s come from a different, seven-run sample.

The three shards are already nearly equal **on average**. The maximum is far above the average shard (544 against 466 s) mainly because runner speed varies: the speed factor of one job runs from 0.73 to 1.32 (p10 0.78, p90 1.27), and the fastest and slowest job of one run differ by 1.41 times on average. The spread on 21 Dec was the same (0.75 to 1.27), so the spread did not change. A shift in **average** runner speed between the two dates cannot be separated from changes in the files: the fit sets the mean speed of each sample to 1.

## 4. What drove the growth

| Component (per run) | 21 Dec | 30 Dec | Change |
| --- | --- | --- | --- |
| Core files | 1043 | 1198 | +155 |
| Summed file time | 6515 s | 7566 s | +1050 s |
| of which files present in both samples (906) | 5563 s | 5532 s | -31 s |
| of which files only in the older sample (141) | 952 s | 0 | -952 s |
| of which files only in the newer sample (299) | 0 | 2034 s | +2034 s |
| Unused slot time per shard (wall minus summed / 6) | 9 s | 45 s | +36 s |

The 60/40 split below is an accounting split of the wall time, not a proof of cause.

- **More test work, about 60% of the wall growth.** 1050 s over six slots is 175 s of the 288 s (log wall) added to the sum of shards. Renamed or split files count as removed and added.
- **Stale weights, about 40%.** Three shards times 36 s is 108 s. 637 of 1198 files have no weight entry and are treated as 0.5. Heavy ones among them therefore start last and run alone at the end. `person-enrichment-executor.mjs`, `film-prediction-runtime.mjs` or `person-search-index-operator-pass.mjs` was the last file to finish in 115 of 120 replayed jobs. The model agrees in size: refitting, out of sample, cuts the three-shard sum from 1388 to 1281 s (107 s).
- **Files in both samples are flat in total**, but not individually: `catalog-enrichment-universal.mjs` went from 13 to 158 s and `catalog-enrichment-monitor.mjs` from 3 to 64 s, offset by other files getting cheaper.
- The best point was 22 Dec, after the test-engineering series: mean max 358 s, sum 933 s ([AIR-991](air-991-ci-census-2026-12-22.md)). The sum has grown about 50% since then.

| File | Weight | Fitted cost, 30 Dec |
| --- | --- | --- |
| `catalog-enrichment-universal.mjs` | 10 | 161 s |
| `film-prediction-runtime.mjs` | none (0.5) | 126 s |
| `person-enrichment-executor.mjs` | none (0.5) | 93 s |
| `catalog-enrichment-monitor.mjs` | 3 | 63 s |
| `mcp-site-analytics-taste.mjs` | none (0.5) | 48 s |

## 5. Validation of the model

- **Scheduler replay** with a job's own file times and real file list: mean absolute error 0.1%, worst job 0.7%.
- **Forecast:** file costs and speeds fitted on the older 20 runs, predicting the newer 20. Mean max shard 540 s against 557 s measured (**-3.1%**); mean sum 1402 against 1390 s. For a **single** job the mean absolute error is 18.5%, because its runner speed is not known in advance. The model is usable for averages, not for one run.

## 6. Options

**Model**, out of sample: weights fitted on the older 20 runs, times and speeds from the newer 20. Current weights with three shards are the reference (544 s, equal to the measured mean of the 60 runs).

| Option | Mean max shard | p90 | Mean feedback | Extra cost |
| --- | --- | --- | --- | --- |
| Today: 3 shards, current weights | 544 s | 606 s | 9.7 min | none |
| (a) 3 shards, refitted weights | 504 s | 573 s | 9.0 min | none |
| (b) 4 shards, current weights | 440 s | 495 s | 8.0 min | 1 job per run |
| **(a+b) 4 shards, refitted weights** | **391 s** | **424 s** | **7.2 min** | 1 job per run |
| 5 shards, refitted | 321 s | 347 s | 6.0 min | 2 jobs per run |
| 6 shards, refitted | 270 s | 286 s | 5.1 min | 3 jobs per run |
| 7 shards, refitted | 236 s | 256 s | 4.6 min | 4 jobs per run |

- **Uncertainty:** the max shard of single runs has a standard deviation of 59 s (the 60 runs), so a 20-run mean carries about ±26 s (95%). The model also ran about 3% low. For four refitted shards that means roughly 390 to 405 s before sampling noise; the modelled deviation there is 39 s, or about ±17 s for a 20-run mean.
- With current weights 5, 6 and 7 shards give 384, 334 and 307 s: more shards without a refit waste a large part of the gain.
- **The 180 s per-shard target is not met even with seven shards.**
- **(c) Larger runner:** not available (section 7). **Estimate** of the best case, 8 vCPU with 12 files at a time and unchanged file times: 258 s with three shards. The runner also caps itself at six files, so a bigger machine alone would change little without a code change.
- **(d) More files at a time on the current runner:** not shown. If file times did not change, eight files at a time would give 379 s, but that is an upper bound. The last measurement ([AIR-408](test-suite-air-408-2026-11-10.md)) was made on a local 4-CPU machine with the smaller suite of that time, not on a GitHub runner. It found 3% less wall time for 25% more summed time. CI logs hold no CPU figures. A local comparison was discarded because the machine was already 81% busy.
- **(e) Slow files:** not the limit today. **Model**: halving the four slowest files gives 479 instead of 498 s with three shards and 371 instead of 386 s with four (all 40 runs). The slowest file, 161 s, would start to matter near seven shards.

## 7. Cost and limits

- The repository is **public** and owned by a **personal account** (`gh api repos/vladimino/iptv-watchlist`).
- GitHub documentation, read on 30 Dec 2026 in its public source repository `github/docs` (`main`), because `docs.github.com` is blocked in this session:
  - Standard runners are free and unlimited on public repositories, so included minutes do not apply. `ubuntu-latest` there has 4 vCPU and 16 GB; in a private repository 2 vCPU and 8 GB ([runner table](https://github.com/github/docs/blob/main/data/reusables/actions/supported-github-runners.md), [billing](https://github.com/github/docs/blob/main/content/billing/concepts/product-billing/github-actions.md)).
  - Larger runners are only for organizations and enterprises on GitHub Team or Enterprise Cloud ([permissions](https://github.com/github/docs/blob/main/data/reusables/actions/larger-runner-permissions.md)). They are not free for public repositories; Linux x64 costs $0.012 (4-core) or $0.022 (8-core) per minute ([pricing](https://github.com/github/docs/blob/main/content/billing/reference/actions-runner-pricing.md)).
  - Concurrent standard jobs: 20 on Free, 40 on Pro ([limits](https://github.com/github/docs/blob/main/content/actions/reference/limits.md)).
- **Estimate** for 8-core runners after a move to a Team organization: 30 Dec used 5251 runner minutes in 18 hours. At about half the time that is about 2600 minutes, or $57 for the day.
- If the repository became private, both the free minutes and the 4 vCPU size would end and every figure here would need a new measurement.

**Concurrency**, all workflows, 30 Dec 00:00 to 18:00: measured peak 18 jobs, queue p90 23 s, three jobs waited over 60 s (about 5 min each, with at most five jobs running, so not this limit). **Model**, same runs replayed without queueing:

| Shards | Peak jobs | Minutes above 20 jobs | Runner minutes |
| --- | --- | --- | --- |
| 3 | 18 | 0 | 5251 |
| 4 | 21 | 0.8 | 5528 |
| 5 | 25 | 2.9 | 5717 |
| 6 | 26 | 9.9 | 5910 |
| 7 | 28 | 37.4 | 6102 |

The account plan was not readable, so 20 is the cautious limit. Even then four or five shards would rarely queue on a day this busy.

## 8. Scope of a later change

Places that name three shards or their job names:

- **Required checks:** the active ruleset `main-quality-gate` requires `Test and build`, `Test shard 2 of 3` and `Test shard 3 of 3`. There is no classic branch protection. **If a job is renamed, no pull request can merge until the owner edits the ruleset**, and open branches keep reporting the old names. A new fourth job does not gate merges until it is added there.
- **Deploy safety:** `needs: [test-and-build, test-shard-2, test-shard-3]` of `deploy` (`.github/workflows/ci.yml`, line 157) must name every new shard. **If the fourth job is missing there, a failing shard does not stop a production deploy.** Change it in the same commit that adds the job.
- **Workflow:** `.github/workflows/ci.yml`, job ids, names, concurrency groups, `--shard N/3` and comments.
- **Scripts:** `scripts/ci-telemetry.mjs` (`CORE_JOBS`, R2 wording). `scripts/run-tests.mjs` accepts any count; only comments and the shard 1 offsets assume the present layout.
- **Tests:** `tests/run-tests-runner.mjs` (core balance asserted for three shards only; it must be extended to four), `tests/test-classification.mjs` (counts 1 and 3), `tests/ci-telemetry.mjs` and `tests/fixtures/ci-telemetry/bundle.json`.
- **Agent and contributor guides:** `AGENTS.md`, `CONTRIBUTING.md`, `.claude/skills/start-trello/SKILL.md`.
- **Docs:** `docs/process/agent-workflow.md`, `docs/process/ci-telemetry.md`, `docs/architecture/deployment-and-rollback.md`, `docs/runbooks/deployment.md`, `docs/runbooks/discovery-ledger.md`, `docs/runbooks/film-aggregate-activation.md` ("three core test jobs"), `docs/runbooks/film-retention.md`, `docs/runbooks/tmdb-tv-identity-correction.md`, `docs/reference/scheduled-task-prompts/hourly-predictions-batch-v2-task-id-delta.md`.

Dated evidence and archive pages are history and stay as they are.

## 9. Limits of this evidence

- One busy day; the four-shard and larger results are modelled, never run. The model assumes that file times and runner speeds stay the same when a shard holds fewer files.
- Failed and cancelled runs are excluded from timing.
- Refitted weights were tested in a throwaway copy, not in CI. With both fits (older 20 runs, all 40 runs) `tests/run-tests-runner.mjs` passes, and its core balance conditions also hold for four and five shards: load spread 0.5, shard 1 lighter by 79.5, heavy-file pressure spread at most 0.023 (limit 0.16), serial-only files on different shards. The committed test itself asserts core balance for three shards only.

## 10. Owner decision needed

**Approve four shards with refitted weights**, including the ruleset change above. Five shards is the alternative if 7 minutes is still too slow: about 70 s less, at the price of one more job per run and more frequent queueing.

After delivery, compare 20 core runs with section 3. Expected mean max shard is 390 to 405 s; a result above about 420 s would mean the model does not hold. (440 s is what four shards give with the current weights.) Weights need a refit routine as well: without one the 45 s of unused slot time returns as new heavy files are added.
