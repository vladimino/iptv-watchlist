# ADR 0297: an Event is news — nothing happened, no Event

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-24  
**Approval source:** [the owner's acceptance and the decision on unmatched Diary items, recorded on the pull request](https://github.com/vladimino/iptv-watchlist/pull/2207#issuecomment-8051274502)  
**Related work:** [AIR-1108](https://trello.com/c/VgDcSuGg)  
**Supersedes:** None (amends the decisions listed below)  
**Superseded by:** None

## Context

The Events Log received an Event from almost every periodic run, whether or not anything had happened: two per Letterboxd Sync slot, an hourly Discovery report, a weekly poster result, a report per Producer pass and per enrichment episode. The owner: an Event is news, something must have happened; nothing means no news, and such Events must not even be created, of any type. Failures, warnings and interruptions stay.

## Decision

A writer creates an Event only when there is something to tell. The gate is at creation (or, for a frozen outbox row, at publication), never a filter on read.

| Type | Not created | Still created |
| --- | --- | --- |
| Slot `watchlist` | success or no-op with no added or removed film and no baseline | anything else |
| `ratings` (slot and standalone) | finished cleanly with no added, updated or written entry, no conflict, no unmatched item that is new (`diary.unresolvedNew`), no rating found or settled, no film list, no feed gap | error, interruption, Diary off, incomplete |
| Run-record `watchlist` | no added or removed film, not a baseline | a delta or the first baseline |
| `discovery` hour | no new film and no failure, waiting state or unreadable queue; a repeat of the previous hour's same one | `added > 0`; the first hour of a problem and each change of its status, reason or error; a recovery forgets the problem |
| `discovery` `report_failed` | the planned EPG-priority pause with no new film and nothing else wrong | every other failed close |
| `discovery` `resumed` | always: the start of a search is not news | — |
| `catalog_posters` `final` | completed with nothing found and nothing left to retry, no `deferred` published | `deferred`, `failed`, or closing a published `deferred` |
| `canonical_producer` | `passed`, recorded, `applied = 0`, `failed = 0`, open-at-completion known to be 0 | stopped, held, superseded, unknown counts or open flag |
| `catalog_enrichment` hour and final | only film steps (attempts) | units, errors, failed statements, committed Persons, unknown totals |
| `enrichment` terminal | `complete` with nothing added, updated or failed | stops, `partial`, any change |
| `enrichment` skipped start | a repeat of the same episode: one `already_running` per blocking run, one `catalog_held` per cause since the last started run | the first one |
| `taste_profile` | a version that changed no content (`identity` with no changed field) | every content change |

The EPG is updated once a day and the owner wants the result of every update: **the `epg` Event stays after every completed update.** `started`, `anticipated` and the Catalog enrichment transitions are already created only on a change.

An unmatched Diary item is news **only the first time it appears**. While the same item stays in the feed it creates no Event; a new unmatched item, one that took the place of another included, is news again, and so is one that left the feed and came back. An item is identified by its viewing id (without one, by the Film's slug and the watched day), never by the count. The Ratings run record carries the identities of the last page read to the next run, for the slot and the standalone path alike, and `diary.unresolvedNew` counts the new ones. They are written with the page checkpoint, and a failed read keeps them. Where nothing is known (no stored identities, or a run that compared none), the item counts as new. The cursor and the history still store no unmatched item (ADR 0275).

A suppressed Event is never owed. Either no obligation is created (run record, outbox, pending carrier), or it is acknowledged without publication: the slot carrier row is written `delivered` (the status reads its payload), the Producer outcome row moves to `delivered`, and the episode delivery query does not select a steps-only final. Census and Monitor use the same predicates. Run records, slot rows, checkpoints and statuses keep their meaning. No schema change. Stored Events are neither deleted nor rewritten.

This amends: [0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) decision 4 (two Events per scheduled run); [0239](0239-discovery-reports-a-change-of-state-not-an-unchanged-idle.md) (hourly report while there is work, and the episode-start Event); [0111](0111-discovery-hourly-reports.md); [0208](0208-producer-outcome-events-delivery-store.md) (a report per completed pass); [0268](0268-catalog-enrichment-hourly-episode-progress.md) decision 2 (`steps` as useful work) and [0233](0233-catalog-enrichment-episode-report.md) (the final); [0146](0146-batch-v2-single-terminal-prediction-event.md) (one terminal Event per run becomes at most one); [0179](0179-weekly-automatic-catalog-poster-retry.md) (a zero-result week writes `final`); [0180](0180-skipped-predictions-start-is-a-neutral-event.md) (one Event per refused request); [0190](0190-catalog-held-start-is-a-skipped-event.md) decisions 1 and 3 (a `catalog_held` Event per refused request with its own request id becomes one per cause since the last started run); [0118](0118-discovery-report-failure-notice.md) decisions 1 and 7 (every unpersisted hour writes a notice and every scheduled firing one line: the planned EPG-priority pause and a no-news hour write nothing). Also amended: [0194](0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md) §6 and §7 (the skipped outbox key `skipped:<requestId>` and its replay identity become `skipped:<episode>`; a refusal of an episode already recorded is a no-op; insert-once, cap and compaction rules stay); [0240](0240-events-are-d1-owned-relational-facts.md) (the `taste_profile` owed rule is narrowed: a version that changed no content owes no Event, although its id is absent). Everything else in those records stays.

## Alternatives considered

Hiding no-news Events in the reader was excluded by the owner's decision that they must not be created. Other alternatives: `Not documented`.

## Consequences

The journal shows changes and problems only, so silence no longer proves that a job ran: that is read from run records, status and the Monitor. Counters of silent Discovery hours are not carried into a later report. A skipped start's `requestId` is the first refused request of its episode; a held refusal whose last run cannot be read records nothing, and the next readable one records it. A `report_failed` notice cannot be deduplicated across hours, because the record that would remember it is the one that failed to write. A problem that alternates with a healthy hour is announced each time it returns.

## Recovery and migration boundary

Code only; reverting the code restores the earlier writers. Suppressed Events are not reconstructed. An older Worker drops the Discovery `lastProblem` field and may repeat one problem report. This record authorizes no operation.

## Evidence

- **Original decision:** [AIR-1108](https://trello.com/c/VgDcSuGg)
- **Implementation:** the pull request of this record
- **Dated verification:** not recorded (offline tests only)
- **Uncertainty:** production frequencies of the suppressed cases were not measured

## Follow-ups

The dormant film-prediction runner (`eventOf`) needs the same gate before it is activated.

## Amendment of 2026-12-26: the result after a Producer stop is news

**Status:** Accepted  
**Decision date:** 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2397#issuecomment-8103739476  

The first `canonical_producer` pass of a programme run after a recorded stop writes its Event even when it applied nothing, failed nothing and left nothing open: the stop announced a possible resumption and its result ([ADR 0208, amendment](0208-producer-outcome-events-delivery-store.md#amendment-of-2026-12-26-an-outcome-is-published-when-it-happens)). Every other no-news rule is unchanged.
