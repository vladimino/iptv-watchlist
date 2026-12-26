# ADR 0290: Person enrichment has its own executor, independent of the Film queue

**Status:** Accepted  
**Original decision date:** 2026-12-23  
**Recorded at:** 2026-12-23  
**Approval source:** [PR 2075 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2075#issuecomment-8011582001)  
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg)  
**Supersedes:** None. It amends section 5 of [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) ("existing orchestrator"), and retires the AIR-816 admission and unit shares and the AIR-1003 Person floor inside the Film drain.  
**Superseded by:** None

## Context

Person units ran inside the Catalog Enrichment drain, so their rate was what Film work left: about 3,100 to 3,600 Person units a day against about 194,000 historical Persons with due work (2026-12-23). One drain is serial and was busy about 92% of the time. The owner decided that Person enrichment must not depend on the Film queue.

## Decision

1. One Person executor: the same code, typed state, signals, selection order (ADR 0287), producer and writer, run by its own Workflow (`iptv-person-enrichment`), with its own lease (`projection_run` row `person_enrichment`), statement budget and tick rows (`tick_id` `person:...`). No migration.
2. It is the only consumer of Person signals. The Film drain does no Person work: its Person lane, shares, floor, Watchlist first-core Person deferral and Person wake reasons are removed.
3. Pacing: slices of at most 1,500 statements or 30 s, then a sleep as long as the work (duty cycle 0.5, at least 5 s). D1 `overloaded` or a failing slice doubles the pause (1, 2, 4, 8, 15 minutes). No write under an EPG publication hold. These values are engineering tuning.
4. Stop controls: the Catalog Enrichment control (pauses both), the `person` scope row, and the executor's own pause (`pause_persons` / `resume_persons` on the existing owner settings route).
5. The existing `11-59/15` cron reconciles it: an instance is created when the executor is on and no live lease exists. One instance hands over after 200 slices (see the implementation note on the subrequest limit).
6. It runs by default when the control is active and the `person` scope is on; no activation step.

## Consequences

- Rate (estimate, not measured): about 35,000 units a day at the 0.5 duty cycle, against about 3,000 now.
- D1 load rises and the executor competes with the Film drain and publications for one database. Extra writes are estimated at up to tens of US dollars a month (not measured).
- Upstream cooldown scopes stay shared: a Person `429` also pauses Film requests to that source.
- A Watchlist first core no longer holds Person work back.
- The Person status lane is the executor's newest tick and pause; a lease is not handed in, so "waiting for the Film lease" no longer occurs.
- The Film total-stop rule of ADR 0211 Addendum 1 still counts Person progress, so a working Person executor can hide a Film total stop of that rule. The other Film alerts are unaffected. Changing the rule is a separate decision.
- The hourly Event's Person section comes from the executor's ticks, and only for hours the Film episode publishes.
- The Admin pause has an API action and a state field; no button.
- Tick rows are not pruned: the executor adds up to about 3,000 a day (estimate). Its readers are bounded to 24 hours of the `started_at` index; Film readers of the newest Film tick walk past the Person rows newer than it. A retention rule for `person:` ticks (keeping at least what the hourly report still has to publish) is needed and is not part of this decision.

## Rollback

Revert the change: the drain lane returns. Signals and Person state are shared, so nothing is converted. A running instance of the new Workflow ends with its binding.

## Implementation state (2026-12-23)

The implementation (#2075) was reverted after deployment: in production the executor spent each 30-second slice on inbox consumption and recorded almost no Person units (1 portrait in 18 minutes). Person work runs in the Film drain again, in the ADR 0287 order. The decision stands; a new implementation must first measure the statement rate of the executor.

## Amendment 2026-12-24: EU jurisdiction, staged activation, time-bounded overhead

**Status of this amendment:** Accepted 2026-12-24 (owner: accept and switch on)  
**Approval source:** [PR 2125 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2125#issuecomment-8031737881)

The first delivery (PR #2075) was reverted (PR #2092): its instance ran far from D1 (about 70 ms a statement against 26 ms for the drain) and the signal share was counted in statements, so signal admission took most of each 30 s slice and almost no Person unit was recorded. Measured 2026-12-24: instances without a placement ran in US East at about 100 ms a `SELECT`; a Workflow with jurisdiction `eu` ran in the EU at 33-65 ms.

This amendment changes the decision above as follows; the rest stands.

1. **Placement.** The Workflow is `iptv-person-enrichment-eu` with `jurisdiction: "eu"` (Wrangler 4.152.0 or later). A jurisdiction cannot be changed after a Workflow is created, hence the new name. The earlier `iptv-person-enrichment` resource stays unbound.
2. **Staged activation (replaces decisions 2 and 6 and the pause of decision 4).** The drain keeps its Person lane unchanged and the executor is off by default. One `projection_run` row (`person_enrichment_executor`, outcome `executor`) selects the executor; absent or any other value selects the drain. It is set without a deploy by the owner actions `person_executor_on` and `person_executor_off` of `POST /api/admin/settings/catalog-enrichment`. Exactly one owner does Person work: the drain skips its lane and Person wake reasons while the executor is selected, the executor does nothing while it is not, and every guarded Person write asserts the lease of the selected owner, so a unit in flight across a switch is refused. There is no separate executor pause: switch it off, pause Catalog Enrichment, or disable the `person` scope.
3. **Overhead is bounded by time.** While units are due, signal admission and maintenance take about a third of the slice's **time** (`PERSON_BUDGET.overheadShare`); with no unit due the share lapses. Control, owner, lease and publication hold are re-read every 10 s instead of before every unit; the write guards assert control, lease, owner and scope in each batch.
4. **The rate is visible.** Every drain and executor tick records `d1Ms` and `msPerStatement` (D1 wall time divided by D1 round trips; a batch is one round trip). Executor ticks also record `personSignalMs` and `personUnitMs`.
5. **Second stage, a separate later change:** after the executor is accepted in production, retire the drain's Person lane, the selector and their fences.

6. **Reporting gap, accepted while staged.** Executor ticks belong to no Film episode generation. While the executor is selected, its errors and failed statements raise no Catalog Enrichment Warning or error Event, and its progress appears in an hourly Event only for an hour the Film drain itself publishes: with the drain idle there is none. Watch it through `personExecutor`, the `person:` ticks and the `person_enrichment_failed` log. Closing the gap needs its own episode rule and is not part of this change.
7. **ADR 0211 total stop.** The rule of ADR 0211 Addendum 1 still counts Person progress, so a working executor can hide a Film total stop of that rule. The other Film alerts are unaffected; changing the rule is a separate decision.
8. **Revert order.** Switch the executor off (`person_executor_off`) before reverting the code. The selector row survives a revert: reverted code ignores it, and a later delivery would start the executor at once.

**Rate (estimate from a simulation at 60 ms a round trip, not measured in production):** about 1,000 to 1,900 Person units an hour. The 35,000 a day above stands only in that range's lower part.

**Implementation note 2026-12-24 (subrequest limit).** Cloudflare allows one Workflow instance 10,000 subrequests by default. The first activation reached it on the ninth slice. An instance now also hands over once its slices have made 6,000 D1 and upstream calls.

## Amendment 2026-12-26: rollback path closed, the executor is the only owner

**Status of this amendment:** Accepted 2026-12-26 (owner: the separate executor is stable; close the rollback path)  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2365#issuecomment-8097924212

This is the second stage of point 5 of the amendment of 2026-12-24. It replaces points 2, 5, 6 and 8 of that amendment and restores decision 2 above; the rest stands.

1. **Sole owner.** The Film drain does no Person work: its Person lane, admission share, unit share, floor, Person wake reasons and Person counters are removed. The selector, the owner actions `person_executor_on` / `person_executor_off`, the MCP action `person_enrichment_executor`, `personExecutor.selected` and every check of the row are removed. The `projection_run` row `person_enrichment_executor` is left in the database, dormant and unread. No migration.
2. **Fences.** Every guarded Person write asserts the live `person_enrichment` lease, the control generation and the `person` scope in its own batch. A lease of the Film drain admits no Person write. The owner's pause of people (ADR 0303), the Catalog Enrichment control and the scope row stop the executor as before. The dormant offline function `bootstrapPage` still asserts the drain lease; production has no caller of it.
3. **Rolling deploy.** Where the row says `executor`, as production was set, the previous code already kept the drain out of Person work and already required the executor's lease, so old and new instances agree during the deploy: Person work neither stops nor has two owners.
4. **Waiting on the Film lease is retired.** The Person status state `waiting_film` and the lane fields `leaseUntil` and `filmHold` no longer exist.
5. **Reporting gap, now standing.** Point 6 of the amendment of 2026-12-24 is no longer a staging limit: executor errors and failed statements raise no Catalog Enrichment Warning or error Event, and Person progress appears in an hourly Event only for an hour the Film drain publishes. Watch it through `personExecutor`, the `person:` ticks, the Person status and the `person_enrichment_failed` log. Point 7 (the ADR 0211 total stop counts Person progress) also stands. Changing either needs its own decision.
6. **Rollback.** There is no switch. A code revert brings back the previous code, which reads the surviving row and keeps the executor selected; Person state and signals are shared, so nothing is converted.
