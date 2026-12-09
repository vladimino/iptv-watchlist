---
name: long-running-commands
description: How a session runs `git push` (pre-push hook runs the whole test suite), `npm run test:all` and any other command that takes longer than a few minutes, without hitting the 10-minute tool timeout or silently hanging. Use before the first push, test:all or other long command of a session, and whenever a background task is reported killed or a stop hook says commits are unpushed.
---

# Long-running commands: timeouts and status checks

The pre-push hook runs `npm run test:all --isolate-measurements` (800+ core files) unless a recorded pass covers the pushed tree. A push can take 30+ minutes. Two tool limits bite:

- **Foreground** `timeout` max is 600000 ms (10 min). A long push or suite in the foreground is killed.
- **Background** default is 1800000 ms (30 min). `timeout` is the kill limit, not a wait. **Always pass `timeout: 7200000`** with `run_in_background: true` the first time. A task reported `killed ... reached its background time limit` means the limit was too low; restart once with 7200000, never with the same value.

## Procedure

1. **Prefer a recorded pass over a hook run.** Commit first, run `npm run test:all` once on the final tree (background, `timeout: 7200000`); the pre-push hook then skips the suite for the same content (`scripts/test-pass-record.mjs`). Any later commit that changes executable content, including a merge of `origin/main`, invalidates the record: rerun `test:all` before pushing, or accept the hook's run.
2. **Start once.** One push or suite per tree. Before starting, check nothing is running: `pgrep -af "git push|test:all"`. Never start a second push beside a running one.
3. **Poll, do not just wait.** A background task does not report progress. Read its output file (`Read` on the path given at start) and check `pgrep` and `git ls-remote origin <branch>` every few minutes while working on something else or after a stated interval; "I wait" without a check is a defect. If the process is gone and the remote did not move, the push died: say so and restart with the right timeout.
4. **Stop-hook nags** ("N unpushed commits") are not a reason to start another push. Check the running task (pgrep, output file, `git ls-remote`), reply with that fact in one line.
5. **Verify the outcome, not the exit.** After the push, confirm `git ls-remote origin <branch>` equals local HEAD, then read the check runs of that exact head.
6. **Do not touch the tree while a push or `test:all` runs.** No commit, merge, edit or `git checkout`, even docs-only: a changed tree means "the pass is not recorded for the pre-push hook" and the push is refused after the full run (cost: one whole suite). Write the next change down and apply it after the push finishes.
7. **Capture the real exit code.** `cmd | tail` reports tail's exit 0 even when `git push` failed; a task "completed (exit 0)" proves nothing. Redirect to a log, `echo exit=$?`, and read the log plus `git ls-remote`.
8. **Main moved mid-run** (merge-conflict event on the PR): kill your own push, merge `origin/main`, rebuild, rerun `test:all` once on the merged tree, then push. A run on the old base is wasted.
9. Report plainly when something was killed or stalled and how long it cost; do not describe a dead push as "still running".
