# AIR-669: CI baseline and Test Impact Analysis (TIA) proof of concept

21 Dec 2026 (UTC). Offline, read-only evidence for AIR-669 (no ADR: the owner direction of 21 Dec 2026 is a sequencing decision, not a final rejection). No CI, hook, workflow, classification, weight, flag, Task or production change. Built on `origin/main` `4febb5ed`. Figures are measured unless labelled **Estimate**.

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

## 6. Owner direction and follow-up plan (21 Dec 2026)

The owner chose to repair the nightly and finish test engineering first and to return to TIA afterwards. This is a sequencing decision, not a permanent rejection, and no ADR is needed.

### Decision
1. **Defer TIA (or any selective core gate, including a docs-only skip) now.** Concepts B (path-class gates), C (static graph and manifest), D (hybrid) and E (PR-time selection) are deferred, not rejected forever. The mandatory checks before merge and before deploy (core on three shards, `Test and build`, documentation governance) are unchanged and always run in full. Nightly stays full. No new mandatory gate and no fixed latency quota is created.
2. **Finish test engineering instead** (concept A+), as separate atomic cards (see the task plan below): repair the red nightly, add timing and flake telemetry, evaluate runner, sharding and capacity levers, handle Person V1 hotspots only as their own owner-approved card, and complete the remaining test-engineering audit.
3. **Latency target:** no regression against the refreshed baseline above (mean per-run max shard 432 s, pull request feedback about 8 minutes). This is an engineering goal measured by telemetry, not a CI gate.
4. **Return criteria.** TIA is reconsidered (through a new Concept Review, not automatically implemented) when any of R1 to R3 holds, measured with the same method as the baseline on a refreshed sample; R4 is an owner trigger:
   - **R1** the mean of per-run max shard over 20 consecutive main push or pull request core runs exceeds **600 s** (about +40% over 432 s), or median pull request feedback exceeds **12 minutes**;
   - **R2** the sum of the three shard steps over the same window exceeds **1600 s** (about +40% over 1133 s) after the T3 and T4 levers were applied or rejected;
   - **R3** all of T1, T2 and T3 are delivered or explicitly closed by the owner and R1 or R2 still holds;
   - **R4** the owner reports feedback latency as a problem.
   Telemetry for R1 and R2 is task T2. Numbers are re-entry triggers for a review, not gates, and may be revised by a later ADR.
5. **Pre-agreed design if TIA is revisited** (concise, not a specification; a later ADR may change it):
   - *Selection:* a manifest that extends `scripts/test-classification.mjs` (no second map) with import-graph edges plus explicit edges for `migrations/`, build and Wrangler config, `data/`, fixtures, workflows, `package*.json`, source-text readers, spawn targets and dynamic imports. Every selected or excluded test has a reason and a rule version.
   - *Full-run fallback (any one forces the full set):* an unmapped or unknown file; a change to `migrations/`, `build.mjs`, `data/`, workflows, package files, the test runner, classification, `core-weights.json` or the selector itself; a change to shared storage adapters, transactions, concurrency, idempotency or domain contracts; any test file that reads or spawns a path the manifest cannot resolve; selector error or timeout. Size of PR, agent judgement and directory names are not criteria.
   - *Never selective:* the main push, the deploy gate and the nightly stay full; selection could apply to pull request runs only, and only after an owner decision on weakening the pre-merge gate.
   - *Shadow validation:* selector runs on every pull request and main push, logs selection and reasons, and changes nothing. Promotion needs, on at least 100 consecutive core runs spanning at least 14 days and at least 30 PRs touching `src/` or `scripts/`: zero false skips (a test outside the selection failing in the full run), a replay of at least 20 historical failing core PRs where the selector includes the failing test, an injected-mutant check on a sampled set of source files, fallback rate reported, and a measured gain on pull request wall time of at least 30% in the PRs that select a reduced set. A single false skip resets the count. A small sample without misses does not prove completeness.
   - *Maintenance cost (Estimate):* initial manifest and selector about 1 to 2 weeks of engineering; ongoing about half a day per week of manifest drift and review, because new dynamic, source-text or spawn patterns need explicit edges; one more required reviewer check for test-reading patterns.
   - *Rollback:* a single mode switch to the full set; no data or schema effect.

**Not decided:** shard count, runner size or capacity (T3 evidence, then owner decision), retirement of any Person V1 test (T4), a docs-only skip, and any change to branch protection or required checks.

### Alternatives considered
- **A. Finish test engineering, no selection (chosen as A+: plus repairing the nightly and adding telemetry).** Gains are modest and certain, no false-skip risk, no gate weakening. Per the evidence, rebalancing yields at most about 12%; reaching 180 s needs about 6 to 7 shards, a capacity decision.
- **B. Path-class gates (docs, evidence and ADR only skip core).** Deferred. The saving applies to about 7.5% of PRs (3 of the last 40, one high-throughput day) and nothing on main. In this repository docs-only PRs are exactly where doc-contract tests matter (68 core tests read docs, `AGENTS.md` or README); which of them a docs change can fail, and how skipped required checks interact with branch protection and `paths` filters, was not shown. A broken docs contract would surface after merge. Not worth an owner gate on the present evidence.
- **C. Static graph TIA with manifest.** Deferred. Measured blind spots (446, 485, 210, 188) mean the manifest must be nearly as large as the problem; benefit is bounded to pull request core time, zero on main and deploy; false-skip risk unmeasured.
- **D. B now, C in shadow.** Deferred. Needs a trustworthy nightly and telemetry first, which A+ delivers.
- **E. Pull request-time selection with a full main.** Deferred. Medium-high false-skip risk found only after merge, that is, near deploy.
- **Runner, sharding and caching** are part of A+, not deferred: see T3. Setup and caching are already near zero (about 15 to 20 s); the lever is shard balance and shard count.
- **Moving checks to the nightly** is not an option for pre-deploy protection; the nightly is not a deploy gate.

### Follow-up tasks
Proposed atomic tasks, registered in Trello as separate cards. Order: T1 and T2 in parallel first; T3 after T2 has data; T4 and T5 independent of T3; T6 at the trigger.

| # | Title | Scope | Acceptance | Depends on |
| --- | --- | --- | --- | --- |
| T1 | Repair the red nightly | Triage the 4 performance and the mutation failures of the latest run; separate the owner-deferred two from new ones; fix tests or fix regressions; do not weaken or delete tests | 14 consecutive green scheduled runs, or each remaining failure explicitly deferred by the owner with a record; evidence file | none |
| T2 | CI timing and flake telemetry (return-criteria data) | Read-only script or workflow summary producing per-run shard times, setup, cancel and rerun counts, rerun-pass flakes; documented method; no gate | Baseline refresh reproducible from one command; R1 and R2 can be computed; no new required check | none |
| T3 | Shard, runner and capacity evaluation | Using T2 data size dynamic or greedy rebalancing, a fourth shard, and a larger runner against the 432 s baseline; recommend options | Evidence with measured gain per option and cost; any shard-count or workflow change is an owner decision and a separate delivery | T2 |
| T4 | Person V1 hotspot disposition | Only if the contract a Person V1 file witnesses is retired (ADR 0236 disposition) or a measured section is provably duplicate; case by case | Each retirement or consolidation owner-approved; no coverage loss shown; weights refit; or recorded "no change" | none (owner-gated) |
| T5 | Remaining test-engineering audit | Deterministic time standard, minimal fixtures, duplicate coverage, correctness versus benchmark classification; bounded to measured hotspots | Short audit with prioritised, separately registered fixes; no mass rewrite | T2 helpful |
| T6 | Baseline refresh and TIA return review | Run when R1 to R4 holds or at owner request; refresh baseline, rerun the PoC, new Concept Review | New brief on the card; owner direction before any ADR | trigger |
