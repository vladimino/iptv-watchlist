# AIR-1309: affected nightly tests on a pull request

30 Dec 2026 (UTC). Offline evidence for [the rules](../../process/agent-workflow.md#affected-nightly-tests-on-a-pull-request). Follows the [AIR-669 baseline](air-669-tia-baseline-2026-12-21.md) and [AIR-1308](air-1308-four-core-shards-2026-12-30.md). Figures are **measured** unless labelled **Model**. Sections 1 to 5 were written before the first run on GitHub Actions; [section 6](#6-addendum-30-dec-2026-after-the-merge) adds the first runs and later corrections.

**Owner decision (30 Dec 2026):** a pull request additionally runs the nightly tests it affects. Skipping core tests is not approved; the same selection is only recorded for core.

## 1. Replay of past failures

Each culprit was reproduced: the failing file was run on the merge and on its parent, on the first-parent history of `main`. Selection is `scripts/test-impact.mjs` on the merge against its first parent. `node scripts/replay-affected-tests.mjs` repeats it in a clone with history. All nine are picked by the graph itself; a fallback does not count.

| Nightly run | Failing test | Culprit | Picked of all | Edge |
| --- | --- | --- | --- | --- |
| [52169008462](https://github.com/vladimino/iptv-watchlist/actions/runs/52169008462) | `watchlist-routes.mjs` | #2446 | 43 of 85 | bundle (`build.mjs`) |
| same | same; its parent was already red from #2446, #2454 gives the error in the log | #2454 | 40 of 85 | bundle (`src/availability-reader.js`) |
| [52320373251](https://github.com/vladimino/iptv-watchlist/actions/runs/52320373251) | `watchlist-routes.mjs` | #2474 | 43 of 85 | bundle (`build.mjs`) |
| [52735433105](https://github.com/vladimino/iptv-watchlist/actions/runs/52735433105) | `prediction-p17e-profile.mjs` | #2554 | 54 of 83 | bundle (`build.mjs`) |
| [51576055653](https://github.com/vladimino/iptv-watchlist/actions/runs/51576055653) | `watchlist-routes.mjs` | #2037 (bisect) | 42 of 84 | import of `src/published-epg.js` |
| [51669097620](https://github.com/vladimino/iptv-watchlist/actions/runs/51669097620) | `footer-memory.mjs` | #2167 (bisect) | 27 of 83 | bundle (`src/personal-guards.js`) |
| same | `letterboxd-diary-identity-mutation.mjs` | #2196 | 21 of 83 | mutated file |
| [51592267756](https://github.com/vladimino/iptv-watchlist/actions/runs/51592267756) | `admin-live-reader-mutation.mjs` | #1857 | 51 of 82 | killing test |
| [51048138077](https://github.com/vladimino/iptv-watchlist/actions/runs/51048138077) | `canonical-receipted-writers-mutation.mjs` | #1871 | 48 of 71 | mutated file |

**Not replayed, not catches:** the 300 s timeout of `person-search-index-operator-mutation.mjs` (run 51739154917) and the out-of-memory failure of `prediction-p17e-profile.mjs` (run 51321544695). `prediction-p17e-profile.mjs` also failed in run 51669097620 with the symptom of `footer-memory.mjs`; its culprit was not bisected separately.

## 2. The graph against real file opens

With `strace`, the repository files a test opened were compared with the files its graph reaches. During the prototype 20 of the 79 files were traced. That found one real gap, a local helper around `readdirSync` (`walk('src')`), now a general rule. Seven quick files were traced again with the delivered selector: every opened file is reached. One difference is known and harmless: the bundle cache hashes all build inputs for its key. The other 59 files were not traced.

## 3. Cost

Sample: the last 40 first-parent merges up to `02d81204a`, about one busy day. File times are means of five green scheduled runs of 29 and 30 Dec; the same means, committed as `tests/support/nightly-seconds.json`, balance the two performance jobs (`prediction-p17e-profile.mjs` counts as its measured 149 s).

| Per pull request | Median | p90 | Max |
| --- | --- | --- | --- |
| Added test files (of 79) | 20 | 38 | 43 |
| Runner minutes of the files | 12.1 | 16.6 | 21.1 |
| **Model:** test time of `performance-1`, one file at a time | 4.9 min | 6.3 min | 6.3 min |
| **Model:** test time of `performance-2`, one file at a time | 5.0 min | 6.4 min | 6.4 min |
| **Model:** test time of `mutation`, three files at a time | 1.0 min | 2.3 min | 2.9 min |
| **Model:** slowest of the three | 5.0 min | 6.4 min | 6.4 min |

- Setup adds about 45 s of runner time to each job. The two performance jobs differ by 16 s at most.
- Empty jobs, which pass and say so: `performance-2` in 4 of 40, `mutation` in 7 of 40.
- Fallback: 3 of 40 (two runner changes, one Wrangler configuration change). Changes to `build.mjs` or to entries of the test registry are read exactly and are not a fallback.
- The whole nightly set is 54.8 runner minutes: 42.1 mutation, 12.7 performance and rehearsal.
- Without the mutation rule (a harness is picked only when its harness, killing test, helpers or mutated file changed) the median was about 45 runner minutes in the prototype.
- **Core shadow:** the same rules would have skipped a mean of 45% and a median of 59% of the core weight, a fallback counted as 0%. This is size only.

## 4. Queue model and layout

**Model.** Event replay of the 295 workflow runs created on 30 Dec from 00:00 to 18:00: real arrival times, pull request, main and nightly runs, cancellation of superseded runs, reruns of the same commit taken as description edits. Core is four shards at three quarters of the measured shard time. Extra jobs draw from the 40 selections above, with 45 s of setup and a runner speed factor of 0.78 to 1.27. At most 20 parallel jobs, first in first out, 20 random seeds.

| Extra jobs | Core wait mean | p90 | p99 | max | Added to mean core feedback | Extra result after core, median / p90 |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 0.1 s | 0 | 0 | 63 s | - | - |
| 1 | 2.5 s | 0 | 92 s | 138 s | 2.8 s | +306 s / +569 s |
| 2 | 3.7 s | 0 | 105 s | 154 s | 4.1 s | +217 s / +452 s |
| **3** | 5.5 s | 0 | 123 s | 228 s | 6.3 s | -41 s / +80 s |

Added to mean core feedback at higher load:

| Extra jobs | Measured load | 1.5 times | 2 times | Measured load, limit of 40 jobs |
| --- | --- | --- | --- | --- |
| 1 | 2.8 s | 33.8 s | 66.6 s | 0 |
| 2 | 4.1 s | 40.2 s | 76.3 s | 0 |
| **3** | 6.3 s | 50.6 s | 92.8 s | 0 |

- **Chosen: three jobs** (two performance and rehearsal, one mutation). A pull request is usually merged as soon as core is green. With one job the result comes about five minutes later and would often be missed; with three it is there before core ends in about two of three cases. The price is 3.5 s more mean core delay than one job at the measured load, 17 s at 1.5 times and 26 s at twice the load.
- If the load grows towards 1.5 times, most of the delay comes from having extra jobs at all (34 s with one), so the remedy is a higher job limit or a smaller selection, not fewer jobs.
- **Chosen: a workflow file of its own** with the default pull request events. In `ci.yml` an edited description would start a new run, and its skipped job would cover an earlier red result. A red job would also turn the CI/CD run red and distort the core telemetry, which reads the runs of `ci.yml`.
- The job limit is 30 minutes. The largest performance job takes about 8 minutes at the slowest measured runner speed. All 46 mutation files, which no sampled change selected, would take about 18.

## 5. Limits

- No run on GitHub yet: job times, queueing, flake rate and the check display are unproven.
- A green job does not cover resource failures (slow runner, 300 s file limit, memory), two pull requests that conflict only together, or a mutant that survives because of a product file its harness does not name.
- The false-skip rate of the core selection is unmeasured. It would need the shadow records of many runs compared with core failures.
- Nine reproduced failures without a miss do not prove completeness. Almost any bundled source picks the bundle tests, which explains most of the catches.
- The queue model assumes first in first out and that all parallel jobs belong to this repository; GitHub documents neither.

## 6. Addendum, 30 Dec 2026, after the merge

**Corrections of the selector.** A review found references that gave neither an edge nor "unresolvable": a path after a variable (`root+'/src/x.js'`, also as a template), a path inside a longer text (`node scripts/x.mjs`, the code given to `node -e`), and `path.join(cwd,'src','domain','x.js')` in a module that also joins a file directly in `src/`. These forms now reach the file. With a computed name they reach the files that the module's literals match, or the whole directory when none matches; a partial match can still miss a file. `tests/test-impact.mjs` has a case for each form. A registry that loads but names no non-functional test gave three green empty jobs; it now makes them red.

Measured before (`2a50a3f64`) and after the correction:

| | Before | After |
| --- | --- | --- |
| Replay of section 1 | 9 of 9 | 9 of 9, same counts and reasons |
| Added test files per merge, the 40 merges of section 3, median / p90 / max | 20 / 38 / 43 | same |
| Selected files over the 40 merges | 974 | 974, the same files |
| Runner minutes of the files, median / p90 / max | 12.1 / 16.6 / 21.1 | same |
| Core shadow, mean / median of the skipped weight | 45.3% / 58.8% | same; 107 more picks |
| Pairs of non-functional test and file it reaches, on `c85c84d43` | 50,640 | 50,846: 206 added, none lost |
| The same for core | 427,253 | 434,495: 7,242 added, none lost |

So the 40 merges and nine failures contain no case that the gap would have missed. Three core tests that counted as unresolvable are now followed: the script they reach imports by `import(R+'/scripts/...')`. Other references are still missed in silence. Known examples, not a complete list: paths of variables only, a computed name beside another file named in the same directory, an unknown base with a computed name or a listing, a working directory, a bare directory as a command argument, package scripts and unusual string building ([guidance](../../process/testing-guidance.md#tests-the-affected-test-selector-can-follow)).

**First runs on GitHub.** All jobs were green. Duration is from the start to the end of the job; the wait is from its creation to its start.

| Run | Selection | `performance-1` | `performance-2` | `mutation` | Wait |
| --- | --- | --- | --- | --- | --- |
| [52819126909](https://github.com/vladimino/iptv-watchlist/actions/runs/52819126909), #2612 | fallback: 33 + 2 files | 6 min 6 s | 4 min 51 s | 47 s | 6 s |
| [52821050612](https://github.com/vladimino/iptv-watchlist/actions/runs/52821050612), #2612 | fallback: 33 + 2 files | 6 min 5 s | 6 min 57 s | 42 s | 6 to 21 s |
| [52823508385](https://github.com/vladimino/iptv-watchlist/actions/runs/52823508385), #2614 | graph: 20 + 3 files | 6 min 40 s | 4 min 37 s | 52 s | 5 to 17 s |

- An earlier run of #2612 (52818333772) was cancelled by the next push.
- The fallback runs every performance and rehearsal file, so its 6 to 7 minutes are the broad case; section 3 modelled 6.4 minutes of test time. The same 18 files of `performance-2` took 274 s and 401 s of test time in the two fallback runs, so one run says little about a job's duration.
- Three runs prove neither the flake rate nor queueing under load.
