# AIR-948 CI-3: historical inferred claim setup

15 Dec 2026. Offline. No production read or write. Refreshed onto `db83059e`.

The published file is the pristine migration chain only. Owner-review initialization is applied to each private copy. The published file is copied and never opened for SQL. A hit requires the size named in the file and a SQLite header. The build file is unique and removed on failure; publication is an atomic link. A failed build leaves no `.sqlite` and no `.building` file.

Sharing is per runner root. `IPTV_TEST_RUN_ROOT` is used only when it is a real `iptv-run-*` directory and the same path as `TMPDIR` (what `scripts/run-tests.mjs` sets, and then deletes). A direct run, or a root that fails that check, keeps the file in that process's private directory and removes it on exit. Core CI runs three shards, so three roots: a template is not shared across shards. Two processes can both replay a cold chain; the link keeps a single published file. This note does not claim one replay for the suite.

Measured by `assertTemplateContract` in the runner file (15 Dec 2026, UTC): the first process in a fresh root reported `builds=1`, the second `hits=1` and `builds=0`, and two overlapping processes left exactly one published file. A root whose `TMPDIR` differed received no template directory.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `historical-inferred-claim-runner.mjs` | The gates, drift, a lost response, a resume of `HISTORICAL_RUN_CAP + 1`, and the template contract above | The same resume over `HISTORICAL_RUN_CAP + 5` |
| `historical-inferred-claim-bundle.mjs` | The depth-100 refusal, the original bundle cohort, a six-film same-year resume, and the late competitor | The same-year resume over `HISTORICAL_RUN_CAP + 3` |
| `historical-inferred-claim-runner-bounds.mjs` | The N=12 linear statement bound and the recovery cases. `H930_SCALE` stays opt-in | — |
| `historical-inferred-claim-scope.mjs` | The real v73/v74 footprint and the real 0077 re-scope. These are the remaining cost | — |
| `historical-inferred-claim-recovery.mjs` | Exact-item recovery, including the repeatable walk | — |
| `historical-inferred-claim-fresh-witness.mjs` | The fresh-witness matrix | — |
| `historical-inferred-claim-correction.mjs` | Both correction branches | — |
| `historical-inferred-claim-races.mjs` | The plan/commit races | — |

Focused run, same day, exit 0. Direct invocations (cold private directory, then copies inside that process):

| Command | Wall |
| --- | --- |
| `node tests/test-classification.mjs` | 1001 files, core 908, non-functional 36, split 32, 44 gated checks |
| core runner, including the template contract | 17:06:02–17:06:31 (29 s) |
| core bundle | 17:06:37–17:06:51 (14 s) |
| core scope | 17:06:51–17:09:21 (150 s): the footprint and 0077 contracts, not a second head-chain benchmark |
| nightly runner | 17:09:21–17:10:12 (51 s) |
| nightly bundle | 17:10:12–17:10:47 (35 s) |

Not in this slice: `canonical-person-v1-*`, the remaining migration rehearsals, and CI-4.
