# Testing guidance: deterministic time in core tests

Scope: how core tests (`npm test`) handle time. Source of the standard: the AIR-986 test-engineering audit ([section 4.1](../evidence/ci/air-986-test-engineering-audit-2026-12-21.md)); first application and the measured mutant checks: [AIR-988 evidence](../evidence/ci/air-988-deterministic-time-2026-12-21.md). This is a testing rule, not a runtime contract and not a CI gate: it is checked in review, and `tests/test-classification.mjs` still owns which files are core.

## Standard

1. **Core tests never wait on the wall clock.** A delay, lease expiry, debounce, cooldown, retry back-off or "later" is driven by an injected clock. Preferred shapes already in the tree: a `{now, sleep}` pair whose `sleep` advances a virtual clock (`film-search-r2-harness.mjs`), `sleep: async () => {}` into the operator under test (`canonical-person-v1-retention.mjs`), a frozen `now = () => AT`, `sleepUntil() {}` in Workflow `step` doubles, and virtual page timers (`admin-shell.mjs`).
2. **VM and host time are virtual.** Code run in `vm.createContext` receives a `Date` subclass with a controllable `now` (`ClockDate` in `discovery-fast-recovery.mjs`, `SteppedDate` in `discovery-same-generation-e2e.mjs`), never the host `Date`, so `Date.now()` inside the context does not drift with the test's own duration.
3. **A timestamp a test writes is a value, not `Date.now() + offset` that must still be true later.** Expiry and `dueAt` values are constants relative to the injected `now`; leases the test must keep live are long (60 s), so they cannot race the real clock.
4. **When the clock is the database's, move the stored value.** If expiry is computed by SQLite (`strftime(..., 'now')` in a statement or a trigger) and production SQL must not change, model "time passed" by moving the stored expiry into the past (`identity-evidence-import.mjs`, `identity-evidence-family-b-import-runner.mjs`: the guard triggers are lifted for that one fixture `UPDATE` and restored verbatim in the same session, and the test asserts they are restored). Do not shorten the lease and sleep.
5. **Every time case is a pair.** One assertion with time not advanced ("still held / not expired / still debounced") and one with time advanced past the boundary ("expired / due / fired"). A virtual clock can otherwise silently stop testing the real expiry path.
6. **Observe inside a barrier, assert outside it.** A value read inside a hook that runs under `assert.rejects` must be stored and asserted after the call; an assertion thrown inside the hook would reject the call and satisfy `assert.rejects` for the wrong reason (found in `discovery-same-generation-e2e.mjs`, section 17b).
7. **A real wait is allowed only with a written reason** (a genuine child process, socket or runner-level timeout that cannot be injected) and a margin of at least 10x the work it brackets. List it in the evidence of the card that finds it.
8. **Assert contract, log time.** Time may be logged for evidence; core assertions use counts, ordering and refusal reasons.
9. **Prove a converted case with a one-off mutant.** After converting a wait, mutate the expiry/due/debounce logic locally and confirm the test fails (both directions where possible), then revert. Record the result in the card's evidence; it is not a new gate and no mutation tooling is added.

Event-loop turns (`await new Promise(r => setImmediate(r))`) are an acceptable bound where a test only needs "the other contender has had its chance to arrive"; they depend on no elapsed time.

Not covered here: Person V1 files (a separate contract), and nightly-only timing groups (`nonFunctional(...)` scenarios), which may measure real elapsed time by design.

## Temporary directories (AIR-995)

1. **Import `./tmp-scope.mjs` first.** A test file that creates temporary directories (`mkdtemp`, `os.tmpdir()`, a SQLite file in the temp directory, or a tool that does) starts with `import './tmp-scope.mjs';` as its first import. Run on its own (`node tests/x.mjs`), the file then works in a private `iptv-direct-*` root that is deleted on a passing exit and on SIGINT/SIGTERM. Under `npm test` the runner's own `iptv-run-*` root applies and the import does nothing ([AIR-583](../evidence/README.md)).
2. **A failing direct run keeps its root** and prints its path to stderr, as evidence; delete it by hand. `IPTV_TEST_KEEP_TMP=1` keeps it on a pass too. SIGKILL and a crash cannot be handled.
3. **Never write outside `os.tmpdir()`** and never clean other people's `iptv-*` directories. `tests/tmp-scope-leak.mjs` fails when a file that uses `mkdtemp`/`os.tmpdir()` lacks the first import, and runs fixtures that prove the pass, fail, runner and SIGTERM behaviour.
