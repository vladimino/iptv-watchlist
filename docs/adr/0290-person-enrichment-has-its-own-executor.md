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
5. The existing `11-59/15` cron reconciles it: an instance is created when the executor is on and no live lease exists. One instance hands over after 200 slices.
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
