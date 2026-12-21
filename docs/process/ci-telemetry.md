# CI timing and flake telemetry

`scripts/ci-telemetry.mjs` is a read-only report over the recent runs of `.github/workflows/ci.yml`. It is a measurement aid, **not a required check and not a gate**: no workflow, hook, classification or weight reads it, and its triggers never block merge or deploy.

## One command

```bash
node scripts/ci-telemetry.mjs                 # Markdown report, last 20 core runs
node scripts/ci-telemetry.mjs --logs 20       # add per-file and per-family times from runner logs
node scripts/ci-telemetry.mjs --json          # same numbers as JSON
node scripts/ci-telemetry.mjs --save-bundle bundle.json   # keep the collected data
node scripts/ci-telemetry.mjs --input bundle.json         # recompute offline from a bundle
```

Options: `--repo owner/name` (default: the `origin` remote), `--window N` (default 20), `--max-runs N` (runs listed per event, default 80). It needs an authenticated `gh` CLI with read access to the repository; it uses GitHub REST only (`gh api repos/.../actions/...`), never GraphQL, and prints no credential. The saved bundle holds run and job ids, names, conclusions, timestamps and step timings, and parsed file times, no log text.

## Method

- **Runs read:** completed `ci.yml` runs on `main` (push) and on pull requests, newest first, with the jobs of every attempt (`filter=all`).
- **Core run (the window unit):** a run that concluded `success` and whose three core jobs (`Test and build`, `Test shard 2 of 3`, `Test shard 3 of 3`) each have a successful `Run tests` step in their latest attempt. Failed and cancelled runs are excluded from timing because a failed shard stops early and would understate the time; they are counted separately. The window is the newest N such runs (N = 20), the sample span runs from the newest run back to the oldest window run.
- **Per-run values:** per-shard `Run tests` seconds, `max` (critical path), `sum`; feedback is the attempt start (`run_started_at`) to the end of the last core job; queue is job created to job started (worst shard); setup is every step before `Run tests`; build and bundle validation are reported as ordinary step means. Timestamps have one-second resolution.
- **Cancel and rerun counts:** over the sample span. A cancelled run is labelled "superseded" when a newer run of the same event and branch started before it ended (heuristic; manual cancels are not separated). A rerun is `run_attempt > 1`.
- **Rerun-pass flake:** a core job that failed in an earlier attempt and passed in the latest attempt of a run that concluded `success`; the failed step is recorded.
- **Stage breakdown (optional `--logs N`):** the runner prints `ok   file (12.3s)` per file; the script parses those lines for the newest N window runs and reports the slowest files and "families" (the first two dash tokens of the file name, a heuristic that is not the test classification). Files run in parallel inside a shard, so summed file time is work, not wall time.

## Informational return-to-TIA triggers

The report prints the return criteria R1 and R2 of the CI baseline (the AIR-669 CI baseline, section 6, [pull request 1844](https://github.com/vladimino/iptv-watchlist/pull/1844)) with their current value:

| Trigger | Computed as | Threshold |
| --- | --- | --- |
| R1 shard | mean of the per-run max shard over the window | above 600 s |
| R1 feedback | median pull request feedback over the pull request runs in the window | above 12 minutes |
| R2 | mean of the per-run sum of the three shards over the window | above 1600 s |

"Triggered" means a review (a new Concept Review) is due; it does not change CI. A window with fewer than 20 core runs is flagged incomplete. R3 and R4 depend on delivery state and the owner, not on CI data, and are not computed. Thresholds are constants in the script and follow the baseline; a later decision may revise them.

## Not derivable

Time inside a test file or per test case; mutation or performance work inside a core file; why a rerun happened (only the failed step is known); manual versus automatic cancels; per-file times for runs past GitHub log retention; runner hardware variance (one sample per run).

## Tests

`tests/ci-telemetry.mjs` checks the calculations, flake and cancel detection, trigger evaluation, log parsing and REST-only collection on `tests/fixtures/ci-telemetry/bundle.json`. It makes no network call.
