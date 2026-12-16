# AIR-953 S8b: owed admission inside the Producer pass (inert)

16 Dec 2026, offline, on the real migration chain. No production read or write. The Producer is not switched; the Worker and `runProducerWorkflow` do not import the new stage.

Card: https://trello.com/c/jhctRppx. Builds on [AIR-949 S8a](air-949-s8a-owed-admission-handoff-2026-12-15.md).

## Method

`tests/canonical-producer-owed-integration.mjs` drives `runEpgProducerPass`, the production-shaped entrypoint, with `beforePassComplete: owedAdmissionGate(...)` and `retainOwn: retainOwedUnit(...)`. Every scenario reads the resulting rows (Films, metadata, receipts, unit results, run and chain state) through the sqlite stand-in.

## Findings that changed the S8a module or the driver

First delivery (handoff keeps the cursor; `retainOwn` for the same-run `left_plan` sweep; adopt the gate's run and re-read coverage; no S8a generation guard inside a chain; chunks of 10 for the 48-statement slice cap) stands. The Controller review of that head found three blocking defects, all confirmed and fixed:

1. **A page cap was treated as completion; there was no budget.** The gate reset its keysets each call and completed after `maxPages`, so an unscanned tail could be lost, and a deadline yield restarted the same prefix. Now selection excludes movies the run already holds, reports an exhausted witness, and the stage yields `partial` (never complete) until selection is exhausted; every read, chunk and unit is admitted against budget, deadline and lease.
2. **The synthetic `film_admission` receipt was unsound.** It was dated through a year-ahead horizon, closed only after the unit settled (a crash left a pending receipt beside a settled unit), and the ordinary `drainEpgReceipts` throws `receipt_state_conflict` for any pending Producer receipt, so a pending synthetic receipt would block every later pass before the stage ran. Earlier tests replaced `beforePassComplete` without the drain and missed it. The receipt is **removed**: the open `film_facts` unit is the single durable owed state (compute first). This deviates from the S8a receipt design on purpose. Tests now compose the real exported drain with the gate.
3. **A stop was committed on a stale revision.** The driver checked `gate.stop` before adopting `gate.run`; a chunk could commit and then fail without returning the acknowledged run. The driver now adopts the run first, the stage reads the run back after any failure, and route-systemic errors propagate.

Second Controller review (delta on the head above), both residuals confirmed and fixed:

4. **A non-owed Watchlist prefix could starve the tail.** Raw keys were cut before the owned/unresolved filter and every call restarted at the beginning. Pages that yield nothing now advance the keyset inside the call and do not count as productive.
5. **Admission recovery ran outside the operation gate** (after the handoff and inside resume, before the expired/admit checks). Both are now admitted first; a refusal writes no admission.
6. **Mutable provenance dropped the obligation.** A year-bound digest was recognised only against the current source year, so a changed or vanished source let the same-run `left_plan` sweep supersede the unit. Provenance now recovers the bound year from the digest (bounded year range, only after the cheap checks miss), independent of the current source; the writer validates the current source.

Third Controller review (delta on the head above):

7. **Continuation and the real meter.** Ownership of the Watchlist keys is now filtered by one read, so an owned or unresolved prefix costs no page; admission recovery and resume ask the real meter for recognised operations only (`sweep_read`, `unit`, `sweep_settle`; the old `recover` operation was unknown and would always have been refused). The integration test composes the real `operationCost`/`admitOperation` calculation and fails on an unrecognised operation. Provenance is memoized per pass, restricted to the owed shape, admitted as a `sweep_read`, and a refused or failed classification keeps the unit.
8. **Cross-generation no-loss.** The earlier-run sweep treated an uncovered owed unit as `left_plan`. It now keeps it; the stage transfers it into the current run while its source is eligible (or retires it `source_exit` when the source left), reusing the existing ledger, handoff and guarded facts writer. No broad scan, queue or authority is added.

Found while rewriting the tests: units handed off but never admitted (a stop or lost reply between handoff and recovery) were skipped forever on resume. Resume now recovers the admission through the same owner first.

## Scenarios (all pass)

| Scenario | Observed |
| --- | --- |
| Missing owner, Discovery, with the real receipt drain | Unit admitted, original year written, one applied `film_facts` receipt, unit `settled`/`applied`, no `film_admission` receipt, nothing dated in the future, `open_at_completion` 0, freshness `current`, second pass `already_complete`. Exact provenance: a plain unit with the owed code is not owed. |
| Existing owner, TV, pending, unresolved raw lid | No unit, no Film. |
| No false completion, next generation | A Watchlist movie with no owner stays open and the freshness is not `current`; the next generation holds its own unit and supersedes the old. |
| Stop after committed handoff and admission | The stop is recorded on the acknowledged revision; the next pass settles once. |
| Lost reply on the settlement and on the handoff slice | Read back; one unit, one applied receipt. |
| Stale generation | No write, no passed run. |
| Rollover | Earlier unit superseded, completes with nothing open, `current`. |
| Discovery movie without a year | Recorded open; sibling settled. |
| Systemic failure | Durable stopped run, first unit settled, second open, next pass finishes. |
| 260 open units of another run | This run's unit settled; the other run untouched. |
| Plan cursor | Stays on the plan unit. |
| Page cap with an eligible tail (5 movies, 2 per page, 1 page per call) | Every non-final call is `partial`; all five settle. |
| Unresolved prefix | Three never-owned Watchlist movies do not starve three Discovery movies. |
| Budget and deadline loss inside a chunk and in resume | No call completes while unfinished; continuations finish. |
| Non-owed Watchlist prefix over the whole page allowance | The eligible key behind two owned keys is recorded in the first call; the second call completes. |
| Refusal between handoff and recovery, in resume, lease loss | `partial`, no admission and no facts written; a later call finishes. |
| Source year changed or source vanished after committed admission, same-run restart | The unit stays open (no `left_plan`), no facts, never `current`, no receipt; restoring the source writes the original year and the pass is `current`. |
| Real meter | 60 owned keys before two eligible ones: bounded progress with the documented costs; four Discovery movies finish across instances; every asked operation is recognised. |
| Rollover, admission committed without facts | Discovery-only: old unit `transferred`, one facts write under the new fence, `current`. Changed year: the successor binds the current year. Source departed: `source_exit`, nothing written. Plan covers the movie: `newer_run`, no duplicate write. Lost reply on the transfer commit: old unit not retired early, one successor. Stale fence: nothing moves. Refused classification: the unit is kept. |
| 25 movies | Chunked within the cap; all settle; no stranded receipt. |
| Chain fence | Chain completes in the same commit; a moved nonce writes nothing. |
| Stage disabled after owed units were recorded | Ordinary pass and drain run; the unit is superseded `left_plan`; nothing pending. |
| Inertness | The Worker, workflow, Discovery sweep and driver do not name the stage or the handoff (the workflow only exports `drainEpgReceipts` so a test can compose it). |

## Callsite trace

- `applyFilmFacts` is called by `canonical-epg-producer.js` (the live EPG plan, which creates a Film that is absent), `canonical-dictionary-producer.js`, and now by the inert handoff with `requireExisting: true`. The live EPG writer is the old writer whose retirement belongs to the switch, not to this delivery.
- `reconcileDiscoveryMovie` is called by `canonical-discovery-admission-producer.js` (the live Discovery sweep) and by the inert handoff for a Discovery-sourced movie.
- `admitWatchlistItem` is called by `letterboxd-diary-identity.js` and by the batch admitter of `watchlist-admission-unified.js`; the stage does not call it. A Watchlist-only owed movie waits for that writer's trusted claim.

## Limits

- A refusal-prone prefix (keys whose identity resolves to a refusal) still consumes selection pages inside one call; only keys that are non-movie, held or owned are filtered by the single ownership read.
- A movie that stays owed across generations keeps the pass off `current`; the exit is the owner appearing or the unit leaving the eligible population.
- The stage is exercised through `runEpgProducerPass` only. The retry entrypoint (`retryEpgProducerResultsFenced`) and the workflow are not wired; that belongs to the switch. The stage's budget/deadline/lease inputs are exercised with synthetic meters; binding them to the real Workflow instance meter is part of the switch.
- Real wall time, statement and sub-request cost is not measured here.

Switching the Producer remains a separate card and a separate owner GO.
