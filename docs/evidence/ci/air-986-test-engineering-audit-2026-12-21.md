# AIR-986: bounded audit of the remaining test engineering

21 Dec 2026 (UTC). Offline, read-only evidence for [AIR-986](https://trello.com/c/H6j1Gm5z) (task T5 of the AIR-669 plan, owner direction of 21 Dec 2026). Built on `origin/main` `0974bea1`. **No test, gate, classification, weight, runner, workflow, shard or production change.** Figures are measured unless labelled **Estimate**. The output is a list of *proposed* follow-up cards; none is registered or started by this document, and nothing is moved to the nightly or weakened.

## 1. Method and sources

- Per-file times come from the `ok <file> (<s>)` lines and the `Wall / summed file time` summary that `scripts/run-tests.mjs` prints in the `Run tests` step. Nine shard logs of three successful `CI/CD` runs on `main` were read through the REST API (`gh api .../actions/jobs/<id>/logs`): run `50864254483` (`c6387369`), `50868235512` (`0867668e`) and `50876319711` (`4febb5ed`), three shards each. Every one of the 1045 core files appears in exactly three of the nine logs.
- Local direct measurements (one run, one 4-core machine, no contention): `migrated()` and `loadBundle()` cost. Earlier direct per-file costs are quoted from the [AIR-948 Person V1 disposition](air-948-ci-3-person-v1-disposition-2026-12-18.md).
- ~15 of the most expensive files were read (headers, setup, waits, clock use) and their classification entries in `scripts/test-classification.mjs` checked. Baseline context: the AIR-669 baseline ([PR #1844](https://github.com/vladimino/iptv-watchlist/pull/1844), `docs/evidence/ci/air-669-tia-baseline-2026-12-21.md` on that branch).
- Static text searches over `tests/*.mjs` (1111 files) count patterns; they are indicative, not proof of behaviour.

## 2. Measured hotspots

### 2.1 Shard time and spread

| Run | Shard 1 wall / summed | Shard 2 wall / summed | Shard 3 wall / summed | Sum of summed |
| --- | --- | --- | --- | --- |
| 50864254483 | 302.5 / 1806 | 287.3 / 1661 | 284.3 / 1671 | 5138 |
| 50868235512 | 434.1 / 2593 | 296.3 / 1715 | 462.2 / 2713 | 7021 |
| 50876319711 | 420.5 / 2518 | 302.9 / 1754 | 400.9 / 2329 | 6601 |

- The *same files* cost 5138 s of summed file time in the fast run and 7021 s in the slow one (+37%). Shard 2 is stable (1661 to 1754 s); shards 1 and 3 swing by up to 1.6x (shard 3: 1671 to 2713 s). The critical path is set by runner contention, not by the file set: a rebalance cannot remove it (consistent with the AIR-669 ceiling of about 12%).
- Concurrency per shard is about 5.8 (summed / wall, `jobs 6`). CI file times are about 2 to 2.5x the direct times (for example `canonical-person-v1-retention.mjs`: 60.4 s direct on 18 Dec, 140 s mean in CI): the files are CPU-bound child-process work (sqlite3 CLI, node) competing on one runner.

### 2.2 Distribution is flat

Mean over three runs, about 1045 files per run (one run listed 1041), total 6258 s of summed time (mean per run):

| Slice | Summed seconds | Share |
| --- | --- | --- |
| Top 5 files | 444 | 7% |
| Top 10 | 707 | 11% |
| Top 25 | 1295 | 21% |
| Top 50 | 1978 | 32% |
| Top 100 | 2946 | 47% |

Median file 3.2 s; 170 files above 10 s, 69 above 20 s, 31 above 30 s, 5 above 60 s. There is **no single dominant hotspot**: the lever is cross-cutting setup cost, not a handful of files. By family (summed seconds): `canonical-person-*` 549, `d1-migration-*` 536, `canonical-producer-*` 366, `catalog-enrichment-*` 245, `film-search-*` 155, `film-prediction-*` 153, `film-aggregate-*` 153, `historical-inferred-*` 118, `identity-evidence-*` 117.

### 2.3 The 15 most expensive files read (mean of three runs; spread = min to max)

| File | Shard | Mean s | Spread | Classification today |
| --- | --- | --- | --- | --- |
| `canonical-person-v1-retention.mjs` | 1 | 140.2 | 102.7 to 163.1 | core, retained (AIR-948 CI-3) |
| `canonical-person-v1-parity.mjs` | 2 | 84.0 | 82.1 to 86.5 | core, retained |
| `canonical-person-v1-proof.mjs` | 3 | 83.5 | 60.8 to 100.8 | core, retained |
| `canonical-person-v1-reconcile.mjs` | 1 | 75.8 | 57.8 to 88.3 | core, retained |
| `historical-inferred-claim-scope.mjs` | 3 | 60.6 | 37.6 to 80.0 | core |
| `identity-work-archive-evidence.mjs` | 3 | 58.1 | 40.3 to 72.6 | split (performance part nightly) |
| `film-aggregate-route-audit.mjs` | 3 | 54.8 | 39.9 to 64.0 | core |
| `personal-g1-window.mjs` | 3 | 52.8 | 42.9 to 59.3 | core |
| `film-search-r2-harness.mjs` | 1 | 49.3 | 48.1 to 50.4 | split (prove lifecycle nightly) |
| `film-aggregate.mjs` | 2 | 47.6 | 45.0 to 49.5 | split (scale nightly) |
| `canonical-person-v1-diagnostics.mjs` | 1 | 44.9 | 34.3 to 52.6 | core, retained |
| `d1-migration-window-production.mjs` | 3 | 42.6 | 32.8 to 54.4 | core |
| `letterboxd-sync-bundle-open-authority.mjs` | 1 | 41.8 | 30.8 to 48.4 | core |
| `view-index-d1-source.mjs` | 1 | 41.7 | 32.8 to 46.7 | core |
| `canonical-producer-ensure-successor.mjs` | 1 | 40.9 | 29.5 to 47.8 | core |

The file-level spread (up to 1.6x within one file) confirms 2.1: file cost is dominated by contention-sensitive process work.

## 3. (a) Classification of the reviewed files

The core definition (`CORE_REASON`) already excludes wall-clock, percentile latency, throughput, heap and mutant-kill checks; the 33 split-performance and 30 mutation files carry those at night. In the 15 files read, **no comparative benchmark remains in core**: scale and wall-clock parts of `identity-work-archive-evidence`, `film-search-r2-harness` and `film-aggregate` were already split in AIR-948. The 11 core files that read `performance.now` log it only (spot-checked `prediction-queue-budget`, `prediction-overlay-index`, `film-enrichment-d3-measured-writer`: classification notes say time is logged, not asserted); `discovery-bounded-fence` uses it to order events, which belongs to the time standard in section 4.

| Class | Files | Reasoning |
| --- | --- | --- |
| Correctness / safety / resource contract (keep in core) | the five Person V1 files; `historical-inferred-claim-scope` (scoped schema compatibility, DDL race, token parsing); `film-aggregate-route-audit` (GET/HEAD read-side-effect audit of the real built Worker, ADR 0107, 40-statement budget); `personal-g1-window` (atomic schema-plus-capture batch, authority fence, pins); `d1-migration-window-production` (operator pins, windows, refusals); `letterboxd-sync-bundle-open-authority`, `view-index-d1-source`, `canonical-producer-ensure-successor` (authority, fence, bundle-in-VM contracts); core parts of the three split files | Each asserts results, fences, CAS/replay, refusal reasons, SQL or call counts: the safe-deploy contract. |
| Comparative benchmark / scale | none left in the 15 core files; nightly holds `identity-work-archive-evidence` 15,000-row noise, `film-search-r2-harness` prove child, `film-aggregate` 1,000/20,000 stars | Already separated by AIR-948. |
| Duplicated coverage | **none proven.** Candidates that look repetitive but are distinct: Person V1 "followed" variants (one table each, per the 18 Dec disposition); the 23 `d1-migration-window-v*.mjs` files (similar scaffolding, 443 differing lines between v74 and v75, each pins its own manifest). | Duplication was only *suspected* for scaffolding, not for assertions; see card C4. |

**Person V1 (ADR 0236).** The five Person V1 files cost 428 s of summed time (6.8%); direct cost is about 198 s and setup only about 1.0 s per file (`reconciledWorld` plus the real O2 seed/run). They follow the [owner disposition of 18 Dec 2026](air-948-ci-3-person-v1-disposition-2026-12-18.md) under ADR 0236: all five retained, every scenario group a distinct contract. This audit proposes **no** change to them and no saving is claimed; any retirement or consolidation stays a separate owner-approved card (T4 of the AIR-669 plan).

## 4. (b) Proposed standard: deterministic time and minimal fixtures

### 4.1 Deterministic time

1. **Core tests never wait on the wall clock.** Any delay, lease expiry, debounce, cooldown, retry back-off or "later" is driven by an injected clock. Preferred shapes already present in the tree: a `{now, sleep}` pair whose `sleep` advances a virtual `clock` (`film-search-r2-harness.mjs` pacing tests, 6+ cases), `sleep: async () => {}` into the operator under test (`canonical-person-v1-retention.mjs`, `-diagnostics.mjs`, `-parity.mjs` line 515), a frozen `now = () => AT` (Person V1), and `sleepUntil() {}` in Workflow `step` doubles (`letterboxd-sync-bundle-open-authority.mjs`). 438 test files already use one of these.
2. **Host/VM time is virtual.** For code run in `vm.createContext` (bundle tests), the context receives a `Date` subclass with a controllable `now` (`ClockDate` in `letterboxd-sync-bundle-open-authority.mjs`), never the host `Date`; `Date.now()` inside the context must not drift with the test's own duration.
3. **A timestamp a test writes is a value, not `Date.now() + offset`.** Expiry and `dueAt` values are constants relative to the injected `now`, so they cannot race the real clock.
4. **A real wait is allowed only with a written reason** (a genuine child process, socket or runner-level timeout that cannot be injected) and a margin of at least 10x the work it brackets.
5. **Assert contract, log time.** Time may be logged for evidence; core assertions use counts, ordering and refusal reasons (already the `CORE_REASON` rule).

### 4.2 Minimal sufficient fixtures

1. A test builds the smallest world that exercises its contract: the Person V1 nine-person world and the 250-film pagination holder are examples of the right size; a bigger cohort moves to the nightly scale group only with an equivalent core contract kept.
2. **Schema is a template, not a rebuild.** A test needing "migrations 0001..N" copies a prebuilt read-only template instead of replaying every migration through the sqlite3 CLI; only the migration-chain tests themselves replay the chain. `tests/historical-inferred-claim-support.mjs` already does this (run-level `hist-templates` under the verified `IPTV_TEST_RUN_ROOT`, published atomically, copied, never mutated); `tests/prediction-d1-flow-lib.mjs` `migrated()` does not.
3. Shared expensive artefacts (built Worker bundle, schema templates) are built once per run and treated read-only; a test that mutates one builds its own.

### 4.3 Concrete findings against the standard

**Real timers (74 test files contain `setTimeout(`; 277 read `Date.now()`/`new Date()`; 11 read `performance.now`).** Long, real waits found by search (all in core; **verify per card**, the contexts were read in part):

| Where | Wait | Note |
| --- | --- | --- |
| `discovery-fast-recovery.mjs:143` | 1700 ms real | `dueAt = Date.now()+1500` two lines above: a 200 ms margin under 6-way CPU contention is a flake risk, and a fix is an injected clock, not a longer sleep. |
| `discovery-workflow.mjs:1554` | 2100 ms real | file mean 5.5 s. |
| `identity-evidence-import.mjs:503,530,808` | 3 x 1150 ms real | lease expiry; file mean 15.0 s. |
| `identity-evidence-family-b-import-runner.mjs:305` | 1100 ms real | "after the short lease expires"; file mean 17.3 s. |
| `discovery-same-generation-e2e.mjs:535,580,695,709` | `sleep(2000)` x2, `sleep(500)` x2 (helper is a real `setTimeout`) | file mean 12.9 s. |
| `admin-shell.mjs:505,558,617,631,663` | 5 x 260 ms real | debounce window of the UI; no virtual timer. |
| `events-pagination-ui.mjs`, `events-type-filter.mjs` | 18 sleeps of 20 to 80 ms | both files under 1 s; low value. |
| `canonical-person-v1-parity.mjs:359,376`, `-proof.mjs:245` | 150, 20, 20 ms real | race/async-effect injections; tiny cost, but real timers inside a Person V1 contract. |

Summed wait in this list is under 20 s of file time, so the **saving is small; the value is flake removal** (the margins above are thin on a contended runner). Where tests already inject `sleep`, the pattern is proven (retention, diagnostics, harness pacing).

**Setup rebuilt per test (the large finding).** `migrated()` replays the 91 numbered migration files (`NNNN_*.sql`) (3.0 MB database) through the sqlite3 CLI on **every call**: measured 1.53 s locally in the audit and 7.8 s in the independent review (machine-dependent), against 1 to 3 ms to copy the resulting file. There are 949 `migrated(`/`flowWorld(` call sites in 320 test files (top callers 15 to 24 each), and 276 more files carry their own migration-reading helper. Applied naively, 949 calls x 1.5 s is about 1400 s of direct time, i.e. about a fifth of the 6258 s summed time (**Estimate**, direct time scaled to contended CI time is uncertain). A smaller second item: 65 files call `loadBundle`/`dist/server`, and each runs `build.mjs` (about 1 s locally) on its own.

## 5. (c) Proposed follow-up cards (not registered)

Prioritized. "Saving" is critical-path or summed-file time; **Estimate** unless stated. All keep every existing assertion; none moves a test to the nightly.

### C1: Run-level schema template for `migrated()` and shared test-schema helpers (first)

- **Scope:** make `tests/prediction-d1-flow-lib.mjs` `migrated(upTo)` build each distinct `upTo` once per run in a verified shared root and copy it (the mechanism already proven in `historical-inferred-claim-support.mjs`); then convert the highest-count helpers among the 276 self-appliers; keep tests that *test* the chain (replay 0001..N, apply-order, checksum) on real replay.
- **Acceptance:** a measured before/after of `Run tests` per shard over at least 3 runs each; template published atomically, copied (never mutated), refused when the shared root is not the runner's; one explicit test that a template equals a fresh replay (schema dump equality) for several `upTo`; no assertion removed.
- **Expected saving:** measured inputs: 1.53 s per build, 949 call sites. **Estimate** 10 to 20% of summed file time, about 40 to 80 s on the critical path.
- **Risk of losing a unique contract:** low. A shared mutable template would be dangerous (cross-test leakage), so the card must prove read-only use and a copy per world; migration-chain tests must keep real replay.
- **Order:** 1. Independent of other cards; its result refreshes every later estimate.

### C2: Deterministic time for the real waits found (second, cheap)

- **Scope:** the table in 4.3 (start with `discovery-fast-recovery`, `identity-evidence-import`, `identity-evidence-family-b-import-runner`, `discovery-workflow`, `discovery-same-generation-e2e`, `admin-shell` debounce); inject a clock or `sleep` and keep lease-expiry, recovery-due and debounce semantics; write the 4.1 standard into `docs/process` testing guidance in the same PR.
- **Acceptance:** each converted case still fails when the expiry/due logic is mutated (a one-off local mutant check, not a new gate); no real wait of 1 s or more remains in core without a written reason; focused tests plus three consecutive green CI runs.
- **Expected saving:** under 20 s of summed file time (**Estimate** from the sleeps counted). Main value: flake removal (200 ms margin under contention).
- **Risk:** low to medium. A virtual clock can silently stop testing the real expiry path; each case needs an explicit "time not advanced, still held" negative alongside the "advanced, expired" positive.
- **Order:** 2, independent of C1.

### C3: Build the Worker bundle once per run for read-only bundle tests

- **Scope:** `loadBundle` in `tests/get-write-audit-lib.mjs` and the other bundle loaders (65 files): build once into the verified run root, reuse read-only; tests that mutate or inspect build output keep their own build.
- **Acceptance:** bundle bytes equal a fresh build; no test sees another's `dist`; measured before/after.
- **Expected saving:** measured 0.95 s per build locally, 65 files: **Estimate** 1 to 3% of summed time.
- **Risk:** low; stale bundle across a run is impossible within one run if built from the checked-out tree.
- **Order:** 3, can ship with or after C1 (same run-level cache mechanism).

### C4: Historical migration-window family: measure after C1, then decide (decision card)

- **Scope:** 23 `d1-migration-window-v*.mjs` files (536 s summed, 8.6%) test operators of windows already applied in production, each with its own pinned reference manifest. After C1, re-measure; then inventory per file what is unique (manifest pin, refusal set) versus repeated scaffolding (populate/stop/run/status helpers), and propose a shared support module or parameterization. Retiring a window's test is **not** proposed here: that needs an owner disposition like the AIR-948 v58 to v67 removal and an equivalent surviving core contract.
- **Acceptance:** per-file unique-contract table; either a scaffolding-only consolidation that keeps every assertion, or a recorded "no change" with the measured cost.
- **Expected saving:** unknown until C1 lands (setup is likely a large part of these files, so part of the 536 s is C1's saving); **Estimate** a further 2 to 4% from scaffolding consolidation.
- **Risk:** medium. Window operators pin exact manifests; a consolidation that parameterizes assertions can hide a missing pin.
- **Order:** 4, after C1.

### C5: Re-measure and sweep the next families (after C1 and the T2 telemetry)

- **Scope:** with the timings of runs after C1 (T2 telemetry of the AIR-669 plan), repeat the section 2 census and audit the next two families by measured cost (currently `canonical-producer-*` 366 s and `catalog-enrichment-*` 245 s) against the same classification and duplicate questions; no Person V1.
- **Acceptance:** dated census and a short list of further separate cards, or "no further lever".
- **Expected saving:** not estimable before C1; the flat tail (top 25 = 21%) suggests small per-card gains.
- **Risk:** low (read-only audit).
- **Order:** 5, last.

### Not a card here

- **Person V1:** no card; see section 3 and ADR 0236. T4 of the AIR-669 plan remains the only place a Person V1 change could be proposed, owner-gated.
- **Runner, shard count, contention:** the run-to-run variance in 2.1 (+37% summed time for the same files) is evidence for T3 (shard, runner and capacity evaluation, after the T2 telemetry); it is not duplicated here.
- **Nightly repair:** T1 of the AIR-669 plan.
- **Docs-reading, spawn and bundle tests as a gate class:** a TIA topic, deferred by the owner.

### Ordering and dependencies

C1 and C2 are independent and can run in parallel (different files: C1 touches test helpers and a few self-appliers, C2 touches the files in 4.3). C3 follows C1's mechanism. C4 and C5 wait for measured post-C1 data. None changes branch protection, required checks, shard count or classification.

## 6. Limitations

- Three successful `main` runs, nine shard logs, one runner type under `ubuntu-latest` variance; no per-file rerun, no flake census from reruns (T2). Means hide a 1.6x spread; do not read per-file means as budgets.
- The migration-rebuild and bundle-build costs are single local measurements on a 4-core machine; the scaling to CI contention and the 10 to 20% saving are **Estimates**. Call-site counts are text searches; some of the 949 calls use a cheaper `upTo` or run in tests that must replay the chain.
- Only ~15 files were read in depth; the waits table was found by search of the whole tree but each context was not exhaustively read (hence "verify" in C2). Duplication of assertions was not exhaustively checked; "none proven" is not "none".
- No mutation, replay or timing experiment of a proposed change was run; every saving is a proposal for its card to measure.
- Production impact: none. No Scheduled Task, flag, schema or data operation.
