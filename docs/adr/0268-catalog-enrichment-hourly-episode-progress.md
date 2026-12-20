# ADR 0268: Catalog Enrichment reports hourly progress on a busy episode, and is silent when the hour had no work

**Status:** Accepted  
**Original decision date:** 2026-12-12 (product direction); Product Owner Accepted option A 2026-12-20  
**Recorded at:** 2026-12-20  
**Approval source:** Product Owner Accepted option A (hourly episode progress) on 2026-12-20, recorded on [PR #1797](https://github.com/vladimino/iptv-watchlist/pull/1797#issuecomment-7894765233). Acceptance authorizes implementation, tests, documentation and ordinary delivery of the hourly path and the dormant admission operator. It does not authorize merge until independent review PASS and green exact-HEAD CI, and authorizes no production write, admit, 0088 re-apply, flag, Task or Access.  
**Related work:** [AIR-739](https://trello.com/c/xx13311j); [ADR 0233](0233-catalog-enrichment-episode-report.md); [ADR 0247](0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md); [ADR 0239](0239-discovery-reports-a-change-of-state-not-an-unchanged-idle.md); [ADR 0254](0254-technical-catalog-enrichment-tick-is-diagnostics-not-an-event.md)  
**Supersedes:** None. It **amends** ADR 0233 (the “no hourly job / no new scheduler” sentence and the user-visible report set) and ADR 0247 decision 4 (the published Event kinds), without changing the episode entity, the seal, the frozen interval result, or the warning/error/final identities.  
**Superseded by:** None

## Context

ADR 0233 and ADR 0247 already define a Catalog Enrichment *episode*: one warning and one error at first observation, one immutable final at a confirmed idle or control stop, unknown totals never shown as zero, Monitor recovery independent, reporting never in the effect batch. AIR-927 / ADR 0254 retired the technical per-tick `catalog_enrichment` Event. AIR-738 applied the inert episode schema (migration 0088); this record does not re-apply it.

On 12 December 2026 the Product Owner directed AIR-739 to restore a *user* Catalog Enrichment Event in the journal “as Discovery: with continuous progress, a tick once an hour; silence when the queue is empty” ([AIR-739](https://trello.com/c/xx13311j#comment-6b1d10d0e116d8353adaf4a1), context [AIR-928](https://trello.com/c/hrNpgTQ9#comment-6b1d10b2d3ac070f1aaa6544)). That is an amendment of 0233/0247, not a restore of per-tick publication. Controller residual-final plus hourly *delta* is the engineering detail of this record, not a second owner decision.

The existing reconcile (`11-59/15`) and drain already deliver owed episode Events. Discovery’s hourly identity lives on its own accumulator (`lastClosedHour`). Catalog Enrichment already stores per-tick `finished_at` and counters. A new scheduler, column, flag or reporting subsystem is not justified.

## Decision

**While an admitted episode is busy, the Events Log publishes one create-only progress Event per completed UTC hour that had useful work, computed from the ticks of that hour. An hour with no useful work publishes nothing. Warning, error and final stay one per episode. The stored freeze of the interval is unchanged.**

1. **Cadence without a new scheduler.** `closeHourlyEpisodeProgress` runs on the existing drain and reconcile delivery path (`deliverOwed`). It groups terminal ticks of the open episode, and of the latest sealed episode, by the UTC hour of `finished_at`. A completed hour is one whose end is strictly before `now` (open episode) or strictly before the seal instant (sealed episode). No cron, Scheduled Task, column or flag is added.

2. **Useful work, then silence.** An hour publishes only when at least one of its ticks stores a positive `units`, `steps` (`filmSteps`), `errors` or `failedStatements`. An hour of only complete idle zeros, or with no ticks, publishes nothing. That is the empty-queue silence of the owner direction.

3. **Identity and create-only publication.** Id `ceep-<lower>-hour-<YYYYMMDDtHH>`. `occurredAt` is the start of that UTC hour. Body `details.report` is `progress`; `counts` are the hour’s delta (NULL unknown, never a false zero), not the cumulative episode total. Publication is `publishEvent` create-only: the `event_record` row is the witness and is never rebuilt. A retry of the same id is a replay. A different body under the same id is `event_identity_conflict` and is not a success.

4. **Residual final.** The current incomplete hour of an open episode, and the close hour of a sealed episode, are not published as progress. Their work stays on the ADR 0233/0247 final (`ceep-<lower>-final`), whose frozen interval totals are still the full `[lower_gen, closed_through]` result (ADR 0244 decision 20 / ADR 0247). A short episode that starts and seals in the same UTC hour publishes no hourly Event, only that final (or nothing, when the interval is proven empty). Hourly deltas are not a second freeze and do not change `catalog_enrichment_episode`.

5. **Warning, error, Monitor.** `ceep-<lower>-sql_warning-1` and `ceep-<lower>-enrichment_error-1` remain one per episode, delivered at first observation. A progress Event does not repeat them. The Monitor keeps its own issues; this record still mints no journal recovery.

6. **Admission stays the open row.** The first open episode row is still `openAdmission` (`lower_gen = attempt_gen + 1` in one INSERT), Events authority `d1`, owner L3 GO (AIR-739). Runtime never calls it. Code rollback after the first open row does not delete Events or the row; turning admission off is `stopAdmission` under a separate GO. No Worker flag.

**Not decided:** the exact owner L3 GO text and digest (derived on the deployed checkout); any re-apply of 0088; a new scheduler; restoring per-tick Events; changing Discovery’s accumulator.

## Alternatives considered

- **Restore per-tick Events.** Rejected by ADR 0254 and by the 12 December direction (not a technical tick).
- **New hourly cron or stored hour cursor.** Rejected: the 15-minute reconcile and `finished_at` already close a completed hour; compute-first.
- **Hourly Event carrying the cumulative episode total.** Rejected as the Controller’s residual-final + hourly delta: a repeated cumulative is not useful progress.
- **Client mute of idle ticks.** Rejected with ADR 0233 (R-J). Silence is a non-publication, not a filter.

## Consequences

A long busy episode produces about one progress card per UTC hour of work, plus at most one warning, one error and one final. Empty hours and idle ticks stay out of the journal. Catch-up after a delayed reconcile publishes missed completed hours create-only, bounded per invocation. A late tick whose `finished_at` falls in an hour that already has an Event does not rewrite that Event.

## Recovery and migration boundary

No schema. No flag. Admission remains a separate owner L3 INSERT. This ADR authorizes implementation, tests and documentation of the hourly path and of the dormant admission operator; it authorizes no production write, apply, flag, Task or Access change. 0088 is not re-applied here.

## Evidence

- **Original decision:** Product Owner direction 2026-12-12 on [AIR-739](https://trello.com/c/xx13311j#comment-6b1d10d0e116d8353adaf4a1).
- **Acceptance:** Product Owner Accepted option A on 2026-12-20 ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/1797#issuecomment-7894765233)).
- **Implementation:** this PR, pending independent review PASS and green exact-HEAD CI.
- **Dated verification:** not recorded. Natural acceptance of a multi-hour busy episode and of idle silence remains AIR-739 after admission, not this record.
- **Uncertainty:** live Events authority, control and lease at the later L3 GO; those are status facts, not this decision.

## Follow-ups

After merge and deploy, the AIR-739 L3 admission GO is a separate operation. Natural journal acceptance after that GO.
