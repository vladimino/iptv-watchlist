# AIR-669: CI baseline and Test Impact Analysis (TIA) proof of concept

21 Dec 2026 (UTC). Offline, read-only evidence for [ADR 0271](../../adr/0271-no-test-impact-analysis-now-finish-test-engineering-and-repair-nightly.md). No CI, hook, workflow, classification, weight, flag, Task or production change. Built on `origin/main` `4febb5ed`. Figures are measured unless labelled **Estimate**.

## 1. Context changes since the card was written

- AIR-948 (CI-1..CI-4, 15 to 18 Dec) moved scale, mutation and rehearsal work to the nightly workflow, split heavy files, refitted shard weights and removed the v58 rehearsal ([CI-3/CI-4 final](air-948-ci-3-ci-4-final-2026-12-16.md)).
- `.githooks/pre-push` is a no-op (`exit 0`); only `pre-commit` runs `check:mutation-targets`. The 20-minute local push cost recorded for AIR-668 is historical.

## 2. Core CI baseline (step `Run tests`, seconds)

Shard 1 is the `Test and build` job. Wall is the whole run to the end of deploy where deploy ran.

| Run | Event | Shard 1 | Shard 2 | Shard 3 | Max | Sum | Wall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [50876319711](https://github.com/vladimino/iptv-watchlist/actions/runs/50876319711) | main | 421 | 304 | 403 | 421 | 1128 | 8.3 min |
| [50868235512](https://github.com/vladimino/iptv-watchlist/actions/runs/50868235512) | main | 435 | 298 | 463 | 463 | 1196 | 8.9 min |
| [50864254483](https://github.com/vladimino/iptv-watchlist/actions/runs/50864254483) | main | 304 | 288 | 285 | 304 | 877 | 6.7 min |
| [50873213757](https://github.com/vladimino/iptv-watchlist/actions/runs/50873213757) | PR | 355 | 290 | 457 | 457 | 1102 | 8.0 min |
| [50866134305](https://github.com/vladimino/iptv-watchlist/actions/runs/50866134305) | PR | 434 | 371 | 458 | 458 | 1263 | 8.1 min |
| [50865806964](https://github.com/vladimino/iptv-watchlist/actions/runs/50865806964) | PR | 327 | 481 | 394 | 481 | 1202 | 8.4 min |
| [50864525901](https://github.com/vladimino/iptv-watchlist/actions/runs/50864525901) | PR | 426 | 299 | 438 | 438 | 1163 | 8.1 min |

- Critical path (slowest shard): 285 to 481 s; mean of per-run max **432 s**; mean per-run sum of the three shards **1133 s**.
- **Estimate** (rebalancing ceiling): a perfect three-way balance of the mean sum is about 378 s, so rebalancing alone can remove at most about 12% of the critical path. The 180 s per-shard quality target needs about 6 to 7 equal shards at the current amount of work (1133 / 180 = 6.3) and is not reachable by rebalancing three shards.
- **Setup is measured, not estimated** (steps of run 50873213757): set up job 1 to 2 s, checkout 4 to 6 s, Node setup 6 to 7 s, `npm ci` 4 to 5 s, so about 15 to 20 s before tests. The earlier 60 to 90 s guess was wrong. Build step 0 s (the build is cheap; Wrangler dry-run and bundle validation add about 7 s). Caching has little left to give.
- `core-weights.json` weights are relative units, not wall seconds (their sum, 5836, is about five times the measured shard-step sum); do not read them as seconds.
- Real catches exist in the sample: PR #1834 runs [50863890245](https://github.com/vladimino/iptv-watchlist/actions/runs/50863890245) and [50861548240](https://github.com/vladimino/iptv-watchlist/actions/runs/50861548240) failed core (`canonical-catalog-titles.mjs`, `canonical-person-reader.mjs`). Many `cancelled` runs are concurrency supersession.
- Per-file CI times were not collected for these runs; they would need log retrieval.

## 3. Nightly (`nonfunctional-tests.yml`)

Scheduled runs from [48094781051](https://github.com/vladimino/iptv-watchlist/actions/runs/48094781051) (8 Dec): failure on 8 and 9 Dec, success on 10 and 11 Dec, then **failure on every one of the 10 scheduled runs from 12 to 21 Dec** (ids 49017742731, 49151280958, 49390965935, 49683214668, 49832546840, 50037093898, 50277457977, 50474145158, 50611709581, 50794635279). Latest, [50794635279](https://github.com/vladimino/iptv-watchlist/actions/runs/50794635279): performance job 10 min with 4 of 40 files failing; mutation job 8 min with failures such as `canonical-catalog-titles-mutation.mjs`; rehearsal job 2 min green. Two failures are owner-deferred ([AIR-948 note](air-948-ci-3-ci-4-final-2026-12-16.md)); which of the others are new was **not** established here. Nightly is not a deploy gate, but while it is red it cannot serve as an audit or shadow substrate.

## 4. Offline proof of concept (static selection)

Method: import graph (`import` edges only) from `tests/*.mjs` through `src/`, `scripts/` and `tests/support/` over the 1045 core and split-core files, applied to the changed-file lists of seven PRs merged on 21 Dec; selection reported as file count and share of `core-weights.json` weight. Throwaway script, not committed, no gate effect.

| PR | Files / code files | Selected files | Weight | Note |
| --- | --- | --- | --- | --- |
| #1828 AIR-976 docs | 11 / 0 | 0 | 0% | docs-reading tests not modelled |
| #1837 AIR-947 | 6 / 3 | 9 | 1% | |
| #1836 AIR-815 | 5 / 2 | 21 | 3% | |
| #1838 AIR-897 | 7 / 2 | 31 | 4% | |
| #1833 AIR-817 | 27 / 10 | 35 | 8% | |
| #1840 AIR-915 | 32 / 20 | 59 | 7% | `build.mjs` unmapped: needs full-run fallback |
| #1830 AIR-766 | 36 / 25 | 568 | 78% | data file and fixture unmapped: full-run fallback |

Blind spots counted by text search (**Estimate**-grade): 446 test files reference `migrations/`, 485 read `src/` text, 210 spawn processes, 188 use dynamic `import()`, 68 read docs, `AGENTS.md` or README. Five of seven PRs would select 1 to 8% of weight; two need the full set. A realistic mix with migration, build, data and dynamic-import fallbacks reduces fewer PRs than the sample suggests. Of the last 40 merged PRs, 3 were docs or evidence only, 36 touched `src/` or `scripts/`, none was tests-only (single high-throughput day).

## 5. Limitations

- The PoC measures selection size only. No mutation injection and no historical regression replay was run, so **false-skip rate is unknown**. Absence of observed misses in a small sample does not prove completeness.
- Seven PRs from one day are not representative. Runner variance (shared GitHub runners) is one sample per run.
- No flake census; nightly failure causes beyond file names and the new-versus-deferred split were not analysed.
- Docs-only skip was not demonstrated: 68 core tests read docs, and which of them a docs change can fail was not established.
- The offline proof of concept script was not committed, so the selection percentages and blind-spot counts are not reproducible from this repository; treat them as indicative only.
