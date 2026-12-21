# AIR-988: deterministic time instead of real waits in core (audit card C2)

Date: 21 Dec 2026 (UTC). Offline, local only (4 vCPU container, Node 22). Standard: [testing guidance](../../process/testing-guidance.md); source: [AIR-986 audit](air-986-test-engineering-audit-2026-12-21.md) section 4.1, table 4.3 and card C2. No production code changed; no assertion removed or weakened; nothing moved to the nightly set; Person V1 files untouched.

## 1. What was converted

| Test file | Real wait before | Now | "Not advanced" side | "Advanced" side |
| --- | --- | --- | --- | --- |
| `discovery-fast-recovery.mjs` | `setTimeout 1700` after `dueAt = now+1500` | `ClockDate` (host time + `clock.skewMs`) in the VM context | skew 1400: still `recovery_waiting`, no create | skew 1700: due, successor started |
| `identity-evidence-import.mjs` | 3 x `sleep(1150)` on 1000 ms leases | leases 60 s; `expireLease(file)` moves the stored `lease_expires_at` into the past (guard triggers lifted for that one fixture `UPDATE`, restored verbatim and asserted restored) | `lease_held` refusal to a second owner before expiry (cases 1 and 3); a prepared batch delivered under a live lease commits (case 2, new) | takeover as a new attempt; the same batch delivered after expiry is refused by the database clock; the stale attempt loses its lease |
| `identity-evidence-family-b-import-runner.mjs` | 120 ms real delay per request (budget 3000 ms) plus `setTimeout 1100` | the delay becomes `elapse(file, 120)`: the stored expiry moves earlier by the same amount per request (same triggers handling); no sleep before takeover | the same 3 s elapsed on a 60 s lease: run completes | on a 1 s lease: `lease_expired` diagnosis, nothing imported, later takeover completes |
| `discovery-workflow.mjs` | `setTimeout 2100` | removed (see 3) | n/a | n/a |
| `discovery-same-generation-e2e.mjs` | `sleep(2000)` x2 (safety timeout in `Promise.race`), `sleep(500)` x2 with a 300 ms lease | `idle(2000)` event-loop turns; leases 60 s; one shared virtual skew `skew(61000)` for the host `Date.now` and the VM `SteppedDate`, reset at the end of each scenario | live lease: expiry in the future, successor refused (17b) | expired by virtual time: prepared batch lands before takeover (17a); successor takes over and the prepared batch rolls back (17b) |
| `admin-shell.mjs` | 5 x `setTimeout 260` | virtual `setTimeout`/`clearTimeout` in the page context, `elapse(ms)` | `elapse(199)` (two sites): no request yet | `elapse(61)` / `elapse(260)`: the debounced read is sent |

Why no production seam: the lease expiry in the two identity-evidence files is computed by SQLite (`strftime(..., 'now')`, in statements and in the 0044 triggers), which a test cannot inject without changing the SQL. The stored-value approach keeps every database-clock check real. In the Discovery files the clock is already read through `Date.now()` in a context the test controls.

A defect in the old test was fixed on the way: in `discovery-same-generation-e2e.mjs` 17b the successor-takeover assertions ran inside the `onBatch` barrier under `assert.rejects`, so a failing assertion would have rejected `routeWrite` and passed. They are now observed inside and asserted outside (verified: mutant 17b-M2 below fails only after this change).

## 2. One-off mutant checks (local, reverted, not a gate)

Each mutation was applied with a one-line substitution, the converted test run once, then `git checkout` of the source file.

| Case | Mutation | Result |
| --- | --- | --- |
| fast recovery | `if(due>now)return waiting` replaced by `if(false)` (never held) | fails (assert) |
| fast recovery | same line `if(true)` (never due) | fails (assert) |
| fast recovery | boundary shifted `due>now+1600` | fails (assert) |
| identity import | claim `expired=false` (never taken over) | fails (`identity_evidence_import_lease_held`) |
| identity import | commit assertion `lease_expires_at>DB_NOW` replaced by `1=1` | fails (error no longer matches `CHECK constraint failed`) |
| identity import | claim `expired=true` (live lease taken over) | **passes, also on the original sleep-based test** (verified): the run-table `UPDATE ... lease_expires_at<=DB_NOW` and the 0044 transition trigger refuse the takeover and surface the same `lease_held`; the database layers mask the JS flag. Not a loss of coverage by this change |
| family (b) runner | `lease_expired` diagnosis never returned | fails (assert) |
| family (b) runner | claim `expired=false` | fails (assert) |
| same generation | `acquireLease` UPDATE `expires_at<=?` replaced by `expires_at<=? AND 0` (expired lease never taken) | fails (assert, 17b) |
| same generation | same UPDATE `OR 1` (live lease stolen) | fails (assert, 17b "live lease refuses the successor") |
| admin shell | `ADMIN_DEBOUNCE_MS = 0` | fails ("time advanced but not past the debounce") |
| admin shell | `ADMIN_DEBOUNCE_MS = 1000` | fails (assert) |

`discovery-workflow.mjs` has no time-dependent assertion at the removed wait (section 3), so no pair or mutant applies.

## 3. discovery-workflow.mjs: why the 2100 ms wait was removable

The block is "the same attempt is admitted once the blocker has cleared". Every expiry in it is a stored absolute value (`dueAt` past, `discovery_lease.expires_at = 0`, a projector window set to `idle`), not a delay, and the assertions are on counts and refusal reasons. Run without the wait the file passed 10 of 10 serial and 40 of 40 under 4-way contention. The original commit (AIR-744) gives no reason in the code; if one is found later it is a new finding, not a regression of this change.

## 4. Stability (10 runs each; then 4 parallel copies x 10 runs on 4 vCPUs)

| File | Serial 10 | 4 parallel x 10 |
| --- | --- | --- |
| `discovery-fast-recovery.mjs` | 10/10 | 40/40 |
| `identity-evidence-import.mjs` | 10/10 | 40/40 |
| `identity-evidence-family-b-import-runner.mjs` | 10/10 | 40/40 |
| `discovery-workflow.mjs` | 10/10 | 40/40 |
| `discovery-same-generation-e2e.mjs` | 10/10 | **38/40** |
| `admin-shell.mjs` | 10/10 | 40/40 |

The two failures in `discovery-same-generation-e2e.mjs` are in the armed-reconcile block (d) (`assert.equal(fired,true)`, converted line 431, the `UPDATE discovery_workflow` hook did not run), which this change does not touch and which runs before any converted case. A second probe of the **original** file from `origin/main` under the same 4-way load: 2 of 40 failed at the same assertion (original line 419). A third probe of the converted file: 1 of 32. So this is a pre-existing contention flake of that block, not introduced or fixed here; the cause is not diagnosed. Reported for a separate card.

Single quiet run, before to after (wall seconds, 4 vCPU, one run each, indicative only): fast-recovery 1.9 to 0.15; identity-evidence-import 14.2 to 11.1; family-b runner 13.6 to 7.1; discovery-workflow 4.6 to 2.4; same-generation e2e 11.0 to 10.9; admin-shell 1.8 to 0.5. About 14 s of file time saved, consistent with the audit estimate (under 20 s); the value is the removed 200 ms to 1 s margins.

## 5. Remaining real waits of 1 s or more in core (search of `tests/*.mjs`)

Searched `setTimeout(..., N>=1000)`, `sleep|delay|wait|pause*(N>=1000)`, `Atomics.wait`, child-process `timeout`, `latencyMs`. Result:

| Where | Wait | Reason kept |
| --- | --- | --- |
| `run-tests-runner.mjs` | `--timeout-ms 400 / 800 / 1500` runner timeouts, a child that sleeps 5000 ms until killed, a 1500 ms child coordination wait | These test the test runner's own wall-clock timeout and child-process handling; the clock cannot be injected without changing what is tested. Margins are the runner's own. |
| `sqlite-session.mjs` | `Atomics.wait` 2 ms polls, 5000-poll cap | The synchronous worker-thread bridge, not a test wait. |
| `prediction-batch-start-keyed.mjs` | `setTimeout 1500/1700` | Inside `nonFunctional('prediction-batch-start-keyed-join-bound')`, the nightly group; the core case of the same contract uses a virtual runner clock (`w.clock`). |
| `canonical-person-v1-*` | 150, 20 ms | Out of scope by the card (Person V1). |
| `events-pagination-ui.mjs`, `events-type-filter.mjs`, others | 5 to 80 ms | Below 1 s; unchanged (the audit rated them low value). |

Limits: the search is textual; a delay computed from a variable or a polling loop (`waitFor` with a 20 s ceiling in `prediction-air-588-abandoned-start.mjs`, a deadline, not a delay) is not detected as a fixed wait.

## 6. Not verified here

CI: three consecutive green CI runs on the exact head are the card's acceptance and are recorded on the PR, not here. Full `npm test` was not run locally (owner rule: optional diagnostic).
