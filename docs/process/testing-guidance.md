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

1. **`npm test` is clean:** the runner gives each run one `iptv-run-*` root as `TMPDIR` and deletes it (AIR-583).
2. **Run a single file with `npm run test:one -- tests/x.mjs`** when disk matters (parallel agent runs, loops). It is `node --import ./tests/tmp-scope.mjs`: the file works in a private `iptv-direct-*` root that is deleted on a passing exit and on SIGINT/SIGTERM. After a failing exit the root is kept and its path printed to stderr, as evidence; `IPTV_TEST_KEEP_TMP=1` keeps it on a pass too. SIGKILL and a crash cannot be handled. The wrapper hides one-off creators from an external TMPDIR measurement by design; it does not make them clean.
3. **A bare `node tests/x.mjs` still leaves the directories of one-off creators** (files that call `mkdtemp(os.tmpdir())` themselves); see the evidence file for the remaining count and size.
4. **A shared helper that creates a temporary directory removes it:** use `scratchDir(prefix)` from `tests/scratch-dir.mjs` (deleted at a passing exit, kept after a failure, only directories it created). New helpers imported by several files must do this; a one-off in a single file may use it too. `tests/tmp-scope-leak.mjs` covers the preload and the helpers fixed so far; it does not force a line into every new test.
5. Never clean `iptv-*` directories you did not create.

## Mutation harnesses and source anchors

A mutation harness finds the rule it mutates by exact source text (an anchor). Mutants run in the nightly and, for the harnesses a pull request affects, in its `Affected nightly tests (mutation)` job, but `npm run check:mutation-targets` (`scripts/check-mutation-targets.mjs`, required CI and the pre-commit hook) checks the anchors of all harnesses statically: it evaluates only the declared mutant list and applies the harness's own occurrence rule.

1. **A new mutation file needs a row in that script**, or the check fails: a `HARNESSES` row (list name, entry shape, `once` or `present`), or a `NOT_COVERED` row with a concrete reason when no source text is looked up. "Mutation file" means a `tests/*mutation*.mjs` name or kind `mutation` in `scripts/test-classification.mjs`.
2. **Declare the mutants in one top-level `const` array of literals and small pure helpers**, closed by `];` at the indentation of its `const`. Helper constants are resolved by themselves; the list must not depend on imports or on test state.
3. **When a source change moves an anchor**, move the anchor and its replacement together, so the mutant keeps its meaning, and run that harness once. Do not delete the mutant or relax the occurrence rule to make the check pass. A green anchor check does not prove that the mutant is still killed.

## Tests the affected-test selector can follow

`scripts/test-impact.mjs` reads the source of a test to find what it depends on ([rules](agent-workflow.md#affected-nightly-tests-on-a-pull-request)). Keep that readable:

1. **Name a repository file as a literal:** `import '../src/x.js'`, `readFileSync('src/x.js')`, `spawnSync(node, ['scripts/x.mjs'])`. These are followed too: a path after a variable (`root + '/src/x.js'`), in pieces (`path.join(root, 'src', 'domain', 'x.js')`) and inside a longer text (`execSync('node scripts/x.mjs')`, the code given to `node -e`). For a computed name (`'src/' + name`), keep the names as literals in the same module; otherwise the whole directory becomes the dependency.
   **The selector cannot see everything, and it does not report what it misses.** Known examples, not a complete list; name the file as a literal beside such code:
   - a path of variables only (`path.join(root, file)`) when no module the test loads has the name as a literal;
   - a computed name beside a literal that names another file of the same directory: one match replaces the edge to the whole directory;
   - an unknown base with a computed name or a directory listing (`readdirSync(SRC + '/domain')`, `SRC` imported);
   - a working directory (the `cwd` option, `cd x && ...`), a bare directory as a command argument (`ls src`) and a package script (`npm run build`);
   - unusual string building, such as path pieces spread from an array.
2. **A module that only does `import(variable)` names its source beside it.** Without that the test is unresolvable and runs on every code change; `tests/test-impact.mjs` fails for a non-functional test like this.
3. **No list of tests per source file exists or should be added.** Edges come from the source, suites and kinds from `scripts/test-classification.mjs`.
4. `node scripts/test-impact.mjs --base origin/main --head HEAD` prints the selection of committed work locally.
5. **A registry that cannot be loaded, or names no non-functional test, makes the three jobs red.** Any other error of the selector falls back to all performance and rehearsal files.
