---
name: long-running-commands
description: Run explicitly requested long test commands and other slow operations without losing their exit status; verify pushes and their exact-head CI.
---

# Long-running commands: timeouts and status checks

Local pre-push does not run tests. Push the focused change after the appropriate local checks; do not run the full suite merely to prepare a push. Required GitHub core CI and independent review still gate merge.

For an explicitly chosen long command, foreground timeout is limited to 600000 ms. A background command defaults to 1800000 ms; set `timeout: 7200000` for a known long diagnostic run. A killed command is not a passing test.

## Procedure

1. Start a command once; check for an existing run before starting a duplicate.
2. Poll the actual output and process; capture the command's exit code, not the exit code of a pipe or tail.
3. Keep the tested checkout unchanged while the selected suite runs. If main moves, verify the integration and repeat the appropriate checks on the updated tree.
4. After a push, verify `git ls-remote origin <branch>` equals local HEAD and inspect the check runs for that exact head. Do not start a duplicate push merely because a stop hook reports unpushed commits.
5. Report killed, failed or unavailable checks accurately. A background or local test is not a substitute for the required GitHub CI.

## Long operations in a cloud session

A cloud container can be restarted or reclaimed while the session waits. A process detached with `setsid`/`nohup` is invisible to the session: nothing reports that it died, and a one-hour check finds that out an hour late.

1. Before launch, find out whether the operation resumes (checkpoint) or starts over, and say so to the owner with the expected duration.
2. Start a tracked background command (`run_in_background`, `timeout: 7200000`) that runs the operation, or watches its exit file and process. It reports the end or the death at once.
3. Past the two-hour limit, restart the watcher when it stops. Set session timers (`send_later`, about 25 minutes ahead) as the backstop; no separate permission is needed for checks. The AGENTS.md rule on ChatGPT Scheduled Tasks protects the owner's few ChatGPT task slots, which session timers do not use (owner, 25 Dec 2026). A timer grants no new production write: a resumable write is rerun from its checkpoint only under the operation authorization that already covers it.
4. On every wake and after every restart notice, check the process and the exit file before anything else.
