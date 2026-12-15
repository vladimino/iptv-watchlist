# AIR-948 CI-3: historical inferred claim setup

15 Dec 2026. Offline. No production read or write. Built on `64c42d40`.

The eight files share one migration chain. Each process used to apply that chain again. They now copy one immutable sqlite file per chain digest (`iptv-hist-templates` in the OS temp directory). A prefix chain (`databaseThrough`) has its own file. Every database is still a private copy. `H930_SCALE` stays opt-in and is not part of either suite.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `historical-inferred-claim-runner.mjs` | The gates, drift, a lost response, and a resume of `HISTORICAL_RUN_CAP + 1` (one partial invocation, then one item) | The same resume over `HISTORICAL_RUN_CAP + 5` |
| `historical-inferred-claim-bundle.mjs` | The depth-100 refusal, the original bundle cohort, a six-film same-year resume, and the late competitor | The same-year resume over `HISTORICAL_RUN_CAP + 3` |
| `historical-inferred-claim-runner-bounds.mjs` | The N=12 linear statement bound and the recovery cases. This is the cost contract, not a benchmark | — |
| `historical-inferred-claim-scope.mjs` | The real v73/v74 footprint and the real 0077 re-scope | — |
| `historical-inferred-claim-recovery.mjs` | Exact-item recovery, including the repeatable three-orphan walk on four items | — |
| `historical-inferred-claim-fresh-witness.mjs` | The fresh-witness matrix on one to three films | — |
| `historical-inferred-claim-correction.mjs` | Both correction branches, replay and the plan/commit race | — |
| `historical-inferred-claim-races.mjs` | The plan/commit races on one and two films | — |

Not in this slice: `canonical-person-v1-*`, the remaining migration rehearsals, and CI-4.

Focused run, 15 Dec 2026, UTC, exit 0:

| Command | Wall |
| --- | --- |
| `node tests/test-classification.mjs` | registry: 999 files, core 906, non-functional 36, split 32, 44 gated checks |
| core `historical-inferred-claim-runner.mjs` | 16:33:52–16:34:17 (25 s) |
| core `historical-inferred-claim-bundle.mjs` | 16:34:17–16:34:31 (14 s) |
| core `historical-inferred-claim-scope.mjs` (template path) | 16:34:31–16:37:00 (149 s) |
| nightly runner | 16:37:00–16:37:46 (46 s) |
| nightly bundle | 16:37:46–16:38:20 (34 s) |
