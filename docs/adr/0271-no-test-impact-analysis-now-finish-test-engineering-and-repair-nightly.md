# ADR 0271: Do not implement Test Impact Analysis now; finish test engineering, repair the nightly, and keep the pre-merge and pre-deploy gates full

**Status:** Proposed  
**Original decision date:** 2026-12-21 (direction A+, Product Owner, recorded on the card; the ADR itself is not yet accepted)  
**Recorded at:** 2026-12-21  
**Approval source:** not documented (ADR acceptance is pending; the direction decision is the owner comment on [AIR-669](https://trello.com/c/4d70sdSd))  
**Related work:** [AIR-669](https://trello.com/c/4d70sdSd); [AIR-668](https://trello.com/c/wOSFGAFZ) / [PR #1007](https://github.com/vladimino/iptv-watchlist/pull/1007); AIR-948 CI-1..CI-4 ([final evidence](../evidence/ci/air-948-ci-3-ci-4-final-2026-12-16.md)); [baseline evidence](../evidence/ci/air-669-tia-baseline-2026-12-21.md)  
**Supersedes:** None  
**Superseded by:** None

## Context

AIR-669 asked whether a deterministic Test Impact Analysis (TIA) should select the mandatory tests of a change. Its premise (25 Nov) was the cost of repeated full runs, including a 20-minute local push. Since then AIR-948 moved scale, mutation and rehearsal work to the nightly, split heavy files, refitted shard weights and removed the v58 rehearsal, and `.githooks/pre-push` became a no-op. The refreshed baseline ([evidence](../evidence/ci/air-669-tia-baseline-2026-12-21.md)):

- Core CI: slowest shard 285 to 481 s (mean of per-run max 432 s), pull request feedback about 8 minutes, merge to deployed about 7 to 9 minutes. Setup is about 15 to 20 s, the build step is about 0 s. The 180 s quality target is unmet and, by estimate, needs about 6 to 7 equal shards at today's work; rebalancing three shards can win at most about 12%.
- The nightly non-functional workflow failed on every one of its 10 scheduled runs from 12 to 21 Dec (performance 4 of 40 files, mutation; rehearsal green). Two failures are owner-deferred.
- A static import-graph selector over seven PRs of 21 Dec selected 1 to 8% of core weight for five and needed the full set for two (one selected 78%). Measured blind spots: 446 tests read `migrations/`, 485 read `src/` text, 210 spawn processes, 188 use dynamic `import()`. False skips were not measured.
- Hard constraints already in force: three core shards plus `Test and build` gate deploy; nightly is not a deploy gate; a main push must stay full-confidence because code rollback does not revert D1 or R2 data; changing mandatory checks is an owner holdpoint. Paid-plan capacity is the baseline, so machine cost is not a constraint; the problem is feedback latency.

## Decision

1. **Do not implement TIA (or any selective core gate, including a docs-only skip) now.** Concepts B (path-class gates), C (static graph and manifest), D (hybrid) and E (PR-time selection) are deferred, not rejected forever. The mandatory checks before merge and before deploy (core on three shards, `Test and build`, documentation governance) are unchanged and always run in full. Nightly stays full. No new mandatory gate and no fixed latency quota is created.
2. **Finish test engineering instead** (concept A+), as separate atomic cards (see Follow-ups): repair the red nightly, add timing and flake telemetry, evaluate runner, sharding and capacity levers, handle Person V1 hotspots only as their own owner-approved card, and complete the remaining test-engineering audit.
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

## Alternatives considered

- **A. Finish test engineering, no selection (chosen as A+: plus repairing the nightly and adding telemetry).** Gains are modest and certain, no false-skip risk, no gate weakening. Per the evidence, rebalancing yields at most about 12%; reaching 180 s needs about 6 to 7 shards, a capacity decision.
- **B. Path-class gates (docs, evidence and ADR only skip core).** Deferred. The saving applies to about 7.5% of PRs (3 of the last 40, one high-throughput day) and nothing on main. In this repository docs-only PRs are exactly where doc-contract tests matter (68 core tests read docs, `AGENTS.md` or README); which of them a docs change can fail, and how skipped required checks interact with branch protection and `paths` filters, was not shown. A broken docs contract would surface after merge. Not worth an owner gate on the present evidence.
- **C. Static graph TIA with manifest.** Deferred. Measured blind spots (446, 485, 210, 188) mean the manifest must be nearly as large as the problem; benefit is bounded to pull request core time, zero on main and deploy; false-skip risk unmeasured.
- **D. B now, C in shadow.** Deferred. Needs a trustworthy nightly and telemetry first, which A+ delivers.
- **E. Pull request-time selection with a full main.** Deferred. Medium-high false-skip risk found only after merge, that is, near deploy.
- **Runner, sharding and caching** are part of A+, not deferred: see T3. Setup and caching are already near zero (about 15 to 20 s); the lever is shard balance and shard count.
- **Moving checks to the nightly** is not an option for pre-deploy protection; the nightly is not a deploy gate.

## Consequences

Advantages: no weakening of any gate; no new selector to maintain; the next decision rests on measured data; the nightly becomes usable evidence again. Costs: PR feedback stays about 8 minutes until T3 or T4 deliver; the 180 s target stays unmet; telemetry and audit tasks consume engineering time. Risk: R1 to R3 thresholds are provisional and may be mis-set; they are triggers for review only. Person V1 files were already re-dispositioned on 18 Dec (all five retained, no loss-free move found), so T4 may legitimately find no saving.

## Recovery and migration boundary

Documentation-only. Nothing is activated and no workflow, hook, flag, Task, data or schema change is made. Reversing this decision is a new ADR. An ADR never itself authorizes operations; each follow-up task is delivered through routine review, and any later change to mandatory checks or required status checks is an owner holdpoint.

## Evidence

- **Original decision:** owner direction A+ on [AIR-669](https://trello.com/c/4d70sdSd), 21 Dec 2026 (Europe/Madrid).
- **Implementation:** none (design only).
- **Dated verification:** [AIR-669 TIA baseline](../evidence/ci/air-669-tia-baseline-2026-12-21.md), captured 2026-12-21 UTC: seven CI runs, ten nightly runs, static-selection proof of concept on seven PRs.
- **Uncertainty:** the baseline is core shard totals and nightly job minutes only; per-stage and per-test-type times (as the card asks) were not collected; false-skip rate unmeasured; per-file CI times not collected; nightly failure causes not triaged; one-day PR sample; docs-only skip not demonstrated; maintenance estimates and return thresholds are judgement, not measurement.

## Follow-ups

Proposed atomic tasks, to be registered in Trello only after this ADR is accepted. Order: T1 and T2 in parallel first; T3 after T2 has data; T4 and T5 independent of T3; T6 at the trigger.

| # | Title | Scope | Acceptance | Depends on |
| --- | --- | --- | --- | --- |
| T1 | Repair the red nightly | Triage the 4 performance and the mutation failures of the latest run; separate the owner-deferred two from new ones; fix tests or fix regressions; do not weaken or delete tests | 14 consecutive green scheduled runs, or each remaining failure explicitly deferred by the owner with a record; evidence file | none |
| T2 | CI timing and flake telemetry (return-criteria data) | Read-only script or workflow summary producing per-run shard times, setup, cancel and rerun counts, rerun-pass flakes; documented method; no gate | Baseline refresh reproducible from one command; R1 and R2 can be computed; no new required check | none |
| T3 | Shard, runner and capacity evaluation | Using T2 data size dynamic or greedy rebalancing, a fourth shard, and a larger runner against the 432 s baseline; recommend options | Evidence with measured gain per option and cost; any shard-count or workflow change is an owner decision and a separate delivery | T2 |
| T4 | Person V1 hotspot disposition | Only if the contract a Person V1 file witnesses is retired (ADR 0236 disposition) or a measured section is provably duplicate; case by case | Each retirement or consolidation owner-approved; no coverage loss shown; weights refit; or recorded "no change" | none (owner-gated) |
| T5 | Remaining test-engineering audit | Deterministic time standard, minimal fixtures, duplicate coverage, correctness versus benchmark classification; bounded to measured hotspots | Short audit with prioritised, separately registered fixes; no mass rewrite | T2 helpful |
| T6 | Baseline refresh and TIA return review | Run when R1 to R4 holds or at owner request; refresh baseline, rerun the PoC, new Concept Review | New brief on the card; owner direction before any ADR | trigger |

Documentation impact of this ADR: `docs/adr/` and `docs/evidence/` only; AGENTS.md, CONTRIBUTING.md, `docs/process/agent-workflow.md` and `docs/runbooks/local-setup.md` are unchanged and are reviewed only if a follow-up changes a gate.
