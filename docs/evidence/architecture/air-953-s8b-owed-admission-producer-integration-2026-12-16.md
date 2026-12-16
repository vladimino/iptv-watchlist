# AIR-953 S8b: owed admission inside the Producer pass (inert)

16 Dec 2026, offline, on the real migration chain. No production read or write. The Producer is not switched; the Worker and `runProducerWorkflow` do not import the new stage.

Card: https://trello.com/c/jhctRppx. Builds on [AIR-949 S8a](air-949-s8a-owed-admission-handoff-2026-12-15.md).

## Method

`tests/canonical-producer-owed-integration.mjs` drives `runEpgProducerPass`, the production-shaped entrypoint, with `beforePassComplete: owedAdmissionGate(...)` and `retainOwn: retainOwedUnit(...)`. Every scenario reads the resulting rows (Films, metadata, receipts, unit results, run and chain state) through the sqlite stand-in.

## Findings that changed the S8a module or the driver

1. **The handoff moved the run cursor onto an owed Film id.** `resumeIndex` skips plan units at or below the cursor, so a resumed pass could skip or redo plan units. The handoff now keeps the run's cursor and uses the owed target only for a run with no cursor (an empty plan).
2. **The same-run `left_plan` sweep dropped owed units.** The sweep runs before `beforePassComplete` and settles a live unit that the plan does not hold. After any stop, crash or partial pass the owed unit was superseded and the owed work was lost, and the next pass could complete as if nothing were owed. `params.retainOwn` now lets the caller keep named units; `retainOwedUnit` names a `film_facts` unit with the owed code and a pending synthetic `film_admission` receipt. Without the parameter the sweep is unchanged.
3. **A gate that commits slices made the completion claim stale.** The completion claim used the run revision and open count read before the gate. A gate that returns `{run}` now has that row adopted and the coverage re-read.
4. **The S8a generation guard contradicts a chain.** Its `NOT EXISTS active chain` clause is false inside a chain pass. When `env.producerFence` is present, the batch already carries the fence and the module no longer adds its own guard or replaces the fence.
5. **The store caps a slice at 48 statements.** A selection page of 50 movies in one slice fails with `film_person_bounded`. The stage hands off in chunks of 10 (four fixed statements plus at most three per movie).
6. **The synthetic receipt has an in-flight window.** `receiptedWrite` closes a receipt only when it is due, and a fresh one owns 120 s (`attemptWindowMs`). It has no executor, so the settlement is stamped after the window. A pending synthetic receipt would otherwise stay in the receipt drain.

## Scenarios (all pass)

| Scenario | Observed |
| --- | --- |
| Missing owner, Discovery | Durable owed unit, admitted through `reconcileDiscoveryMovie`, original year written, `film_facts` receipt applied once, unit `settled`/`applied`, synthetic receipt not pending, `open_at_completion` 0, freshness `current`. A second pass is `already_complete`. |
| Existing owner, TV, pending, unresolved raw lid | No unit, no receipt, no Film. |
| No false completion | A Watchlist movie with no owner stays `open`; the pass reports `open_at_completion` 1 and freshness is not `current`. |
| Crash and lost reply | Handoff and admission committed, stop before the facts. The next pass finds the open unit (the Film now exists, so it is no longer selected), writes the facts and settles once. One admitted Film, one applied facts receipt. |
| Stale generation | Published generation moved before the stage: no facts, no Film, no passed run. |
| Rollover | The earlier generation's owed unit is `superseded` once the owner exists and the new generation completes with nothing open; freshness `current`. |
| Sibling isolation | A Discovery movie with no verified year is not recorded; its sibling is admitted and settled. |
| Systemic failure | A storage failure on the second Film stops the pass (not passed); the first unit is settled, the second open; the next pass settles it. |
| Pending unit behind a full due page | 260 open units of another run; this run's unit is settled and the other run's units stay open. |
| Plan cursor | With a plan unit present the cursor stays on it after the handoff. |
| Many movies | 25 movies are handed off in several slices within the cap; all settle. |
| Chain fence | Inside a chain pass the chain completes in the same commit; a moved owner nonce writes no Film and no facts. |
| Inertness | `worker.js`, `canonical-producer-workflow.js`, `canonical-discovery-admission-producer.js` and `canonical-producer-driver.js` do not name the stage or the handoff. A pass without the gate admits nothing and records no unit. |

## Callsite trace

- `applyFilmFacts` is called by `canonical-epg-producer.js` (the live EPG plan, which creates a Film that is absent), `canonical-dictionary-producer.js`, and now by the inert handoff with `requireExisting: true`. The live EPG writer is the old writer whose retirement belongs to the switch, not to this delivery.
- `reconcileDiscoveryMovie` is called by `canonical-discovery-admission-producer.js` (the live Discovery sweep) and by the inert handoff for a Discovery-sourced movie.
- `admitWatchlistItem` is called by `letterboxd-diary-identity.js` and by the batch admitter of `watchlist-admission-unified.js`; the stage does not call it. A Watchlist-only owed movie waits for that writer's trusted claim.

## Limits

- A Discovery movie whose payload has no verified year is not recorded as owed. It is selected again on every pass at the cost of one bounded read, and it does not count as open coverage. Its admission belongs to the Discovery source.
- A movie that stays owed across generations keeps the pass off `current`; the exit is the owner appearing or the unit leaving the eligible population, after which the next generation supersedes it.
- The stage is exercised through `runEpgProducerPass` only. The retry entrypoint (`retryEpgProducerResultsFenced`) is not wired and not tested with the stage; that is part of the switch.
- Wall time, statement and sub-request budgets of the real Workflow instance are not measured here; the stage does not call `admit`, and the switch must do so against the instance meter.

Switching the Producer remains a separate card and a separate owner GO.
