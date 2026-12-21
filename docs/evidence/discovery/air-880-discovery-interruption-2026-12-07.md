# AIR-880: Discovery interruption at a fixed queue position, then a permanent recovery hold (7 Dec 2026)

Read-only RCA (Workflow step history, Workers Logs, D1 SELECT, deployments API; no production writes). Times UTC unless stated. Sanitized: ids, timestamps and counters only.

## Timeline (7 Dec 2026)

| UTC | Fact | Source |
| --- | --- | --- |
| 15:55:12 | Deploy `2991d9c1…` (PR #1313) | deployments API |
| 16:02:48–16:06:32 | Instance `_0` (series 0): 3 chunks OK, rollover `invocation_budget` | Workflow describe |
| 16:06:33–16:08:50 | Instance `_1`: 3 chunks OK, rollover | Workflow describe |
| 16:08:50–16:11:59 | Instance `_2`: chunk 1–2 OK (`remaining=2139` after chunk 2, 16:10:17.992Z, hop `a5024ebf…`, `checked=13`, `added=2`, `tmdbCalls=16`); chunk 3 threw at 16:10:40.260Z | Workflow describe + Workers Logs |
| 16:09:56 | Deploy `f73beef9…` (PR #1331, docs-only merge) | deployments API |
| 16:11:58–16:13:53 | Instance `_3`: chunk 1 threw at 16:12:30.271Z; next chunk settled `paused/interrupted` at 16:13:49.672Z (hop `71b01757…`, `interruptions=2`, `remainingChunks=4`); `interrupted-gate` exit `interrupted`; stopped `settled=true` | Workflow describe + Workers Logs |
| 16:15:38–16:16:04 | Instance `_4` created by reconcile; gate exit `interrupted` (spent 80 statements in `interruptedRecoveryFacts`); stopped | Workflow describe |
| 16:16:00.995Z | Workflow record written `recovery={attempts:1, reason:'ineligible', hold:'owner_investigation', checkpoint:{hopId:'71b01757…', interruptions:2, at:'2026-12-07T16:13:49.672Z'}}` | D1 SELECT (18:2xZ readback) |
| 16:52 / 17:26 / 18:17 | Further routine deploys; Discovery state unchanged | deployments API + D1 SELECT |

## Primary failures

Exactly two `discovery_workflow_step_failed` lines for script `iptv` in 13:20–18:00 UTC, both step `chunk`, both `code=discovery_unavailable`, `class=code`, `causeName=Error`, `causeClass=limit_exceeded`:

- `_2` at 16:10:40.260Z (version `2991d9c1…`): metered statements 6966 (instance-cumulative), batches 217; chunk step spent 1887 statements, 18 s wall.
- `_3` at 16:12:30.271Z (version `f73beef9…`): metered statements 1706, batches 43; chunk step spent 1659 statements, 17 s wall.

Successful sibling chunks: 36–46 s wall, 2288–2537 statements per chunk step. Excluded by these numbers: CPU exhaustion (whole-instance CPU ~1.0 s), an invocation statement cap hit at step start (the failing chunks ran 17–18 s and ~1.7–1.9k statements in), and the 6 Nov invocation-total shape (the `_3` death happened 1706 statements into a fresh instance).

Both failing chunks resumed from the same cursor left by the last successful chunk (`remaining=2139`), on two different Worker versions. A position-dependent trigger is therefore likely; a transient-only explanation would require the same coincidence twice. **INCONCLUSIVE on the exact statement/phase**: the failure line by design carries no message, and the chunk phase name (`failedAt`) was not logged. ADR 0250 decision 4 adds the phase to the line and to the chunk step output.

## Recovery refusal (separate mechanism)

1. Hop in `_2` died before its checkpoint (`running` record, lease to 16:11:55Z).
2. Hop in `_3` resumed it (`interruptions=1`), died the same way before any status write (lease to 16:13:45.492Z, still named in `discovery_lease` at readback).
3. The next chunk in `_3` found the orphan, `chunkCompleted=false`, `interruptions+1>=2` → fail-closed: wrote `paused/interrupted` with the dying hop's id (`71b01757…`) and `interruptions=2`. Nothing was run, no lease taken.
4. Stored status still names the last successful hop (`a5024ebf…`, `finishedAt=16:10:17.992Z`). ADR 0088's proof required the interrupted hop's own unfinished status → `status_other_hop` → `owner_investigation` → hold. The gate short-circuits on `hold`, so the verdict could never clear on this generation, even under changed code.

Live readback at 18:2xZ: authority `d1/open`, generation 399521, programme `bc11a1c5…` == published; continuation unchanged from 16:13:49.672Z; executor `_4 stopped/interrupted`, `lastUsefulProgressAt=16:10:20.711Z`; no live lease.

## Fix (ADR 0250 Accepted 7 Dec 2026)

Proof accepts the previous hop's finished status as `prior_settled` only with positive attribution (same generation string, parseable non-newer timestamps, no claimed checkpoint for the interrupted hop). The safety argument is the ordinary orphan-resume contract — fenced, keyed-idempotent writes rerun from the same cursor — not a bound on where the dying hop stopped: the chunk's `cheap_pass` status is conditional and may be skipped, and admissions/decisions can land before it. Held records are re-read against the current gate on the fast tick and the hourly ensure (attempts/checkpoint/first backoff preserved; a refusal writes nothing). The failure line and chunk step output gain the phase name from the existing `DIAGNOSTIC_FAILED_AT` vocabulary, and the limit classes gain `subrequest_limit`/`statement_limit` where the cause message allows. Regression tests reproduce the incident shape (`tests/interrupted-recovery.mjs`, `tests/discovery-workflow.mjs`, `tests/discovery-fast-recovery.mjs`). Scenario 13 in `tests/discovery-chunk-budget.mjs` uses the real D1 Authority and SQLite stand-in to verify replay of the dying hop's landed batch with unchanged decision payload and history. The workflow regression asserts separate emitted diagnostics for the original typed limit error and the typed checkpoint failure. [Technical PASS](https://github.com/vladimino/iptv-watchlist/pull/1342#pullrequestreview-6229646208) on `4737d923`; [exact-head CI](https://github.com/vladimino/iptv-watchlist/actions/runs/47915924545) succeeded. [Owner decision A+](https://github.com/vladimino/iptv-watchlist/pull/1342#pullrequestreview-6229805715) authorizes merge/deploy and natural recovery of the pinned run, not manual production operations. Production acceptance is still outstanding.

## Uncertainty

- Exact limit statement/phase of the two deaths (see above); deterministic-vs-transient is argued from same-cursor repetition, not proven.
- Whether a resumed chunk passes the 7 Dec cursor: production acceptance after deploy (AIR-880 `Верификация` if natural evidence is still owed). A repeated death now spends a named attempt with the phase logged, and quarantines after four — visible, bounded, not silent.
