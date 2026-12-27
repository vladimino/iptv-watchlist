# ADR 0315: Display counts come from one stored summary that may be up to an hour old

**Status:** Accepted
**Original decision date:** 2026-12-26
**Recorded at:** 2026-12-26
**Approval source:** [Product Owner decision, 2026-12-26](https://github.com/vladimino/iptv-watchlist/pull/2390#issuecomment-8103010234)
**Related work:** owner request of 2026-12-26; census cost log of AIR-946
**Supersedes:** None
**Superseded by:** None

## Context

The footer, the Admin pages, status routes, MCP tools and run Events show counts: catalogue total, prediction coverage and prediction queue volumes. Each reader computes them again from the whole catalogue, or refuses to.

- The footer's `part=index` read recomputes the collection counts and the coverage from the catalogue about once a minute per open tab: about 15,000 rows per call and about 700 calls a day (figures supplied with the request, not re-measured here).
- One prediction queue census reads about 900,000 rows (same source). The Monitor runs it every hour. The queue status reads (`/api/enrichment/queue/status`, `/api/enrichment/status`, the pipeline status, the Runner's `enrichment_queue` and `enrichment_status`, the diagnostic overview) run it on every call. The number of those calls a day is not measured here; the `prediction_census` log line names each caller.
- The footer and the Admin page overlays refuse the census (`queue_census_not_computed`, `census: not_read`), because asked for by every open tab it overloaded D1. They show no queue volumes.
- A run's start, progress and completion Events load the catalogue to compute coverage.

Owner direction of 2026-12-26: displays need approximate volumes; eventual consistency is fine; the allowed staleness starts at one hour and must be configurable in both directions; exactness is needed only where work is chosen or written; unknown is never zero; the as-of time is shown; D1 rows cost money.

[ADR 0245](0245-d1-native-predictions-computed-selection-and-queue-retirement.md) says that pending, hot, cold and coverage counts are computed on demand and none is persisted. [ADR 0302](0302-footer-reads-recognition-on-demand-and-shows-paused-states.md) forbids adding a counting pass for the footer.

## Decision

1. **One stored summary, two groups.** One new D1 table holds one row per group. Each row carries its own `computedAt`, the Taste Profile version it was computed for, and the counts. A group is replaced as a whole or not at all.

   | Group | Counts |
   | --- | --- |
   | `catalogue` | collection total, watched, rated and Watchlist (today's footer definitions); confirmed Films (the coverage denominator), of them with a current prediction, with a stale prediction only, and with none; programme window total and without a current prediction; off-window total and pending |
   | `queue` | eligible now (null while any Film is unclassified) with its proven part and unclassified part, by hot and cold; deferred and `nextRetryAt`; exhausted; held; recovery waiting; by hot and cold the waiting-work diagnostics of [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 3 that the status reads answer today (possibly waiting, unknown age, oldest-ready time), from which the age is derived at read time |

   Only counts are stored. No Film id, list or per-Film state is stored, and nothing reads the summary to choose, order, admit or write work.
2. **One percentage function.** A percentage is derived at read time by one shared function of two stored counts; there is no percentage when either count is unknown or the total is zero.
3. **Named writer.** A summary step of the scheduled handler is the only writer. No GET, HEAD or MCP read computes or repairs the summary ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).
4. **Trigger and staleness.** The step runs on the hourly tick, with no change detection. The maximum age is one value, default 60 minutes, changed by the owner in the Admin settings; until the owner settings store is delivered, the default applies. A lower value (not below 15) makes the existing 15-minute firing recompute a group that is older than it. A higher value makes the hourly tick skip the `catalogue` group until it is due. No new cron, Task or flag.
5. **The census the Monitor already pays for.** On the hourly tick the census is computed once. The Monitor judges from that fresh result, never from the stored row, and the same result is stored as the `queue` group. If the summary step did not run or failed, the Monitor reads the census itself, as today.
6. **Verdicts stay fresh.** No health verdict, stall verdict, incident or selection takes a count from the stored summary. The footer's progress verdict keeps its present inputs. The thresholds and the progress clock of [ADR 0182](0182-prediction-progress-policy-shared-by-footer-and-monitor.md) and [ADR 0210](0210-prediction-no-progress-verdict-survives-live-runs.md) do not change.
7. **Honesty.** A missing table, a missing row, an unreadable row or an unfinished computation is unknown, never zero. A failed computation keeps the previous row and its `computedAt`; it writes no partial or default value. One group's failure does not touch the other. Every answer that carries summary counts carries their `computedAt`. A row older than three times the maximum age is reported as stale. A row computed for another profile version is served and marked as such.
8. **Consumers.** The footer (`part=index` and its queue counts), the Admin pages, the queue status reads listed above including the Runner's and MCP tools, and run Events read the summary. Lists stay live and bounded (pending page, next hot ids, per-Film facts, Admin recovery lists), as do the run, lease and retry records of the Runner.
9. **Events.** A run Event keeps its own exact added, updated and failed numbers. Its coverage and queue volumes come from the summary with their `computedAt`. `predictionGain` is not computed any more (null): a difference of two hourly values says nothing about one run. Historical Events are not rewritten.
10. **Pause.** The summary step, like the Monitor, is not held by the owner's pause ([ADR 0303](0303-owner-pause-of-background-work.md)): it changes only its own two rows.

```mermaid
flowchart LR
  T[hourly scheduled tick] --> W[summary step, the only writer]
  C[catalogue, programme, view index] --> W
  Q[queue census] --> W
  W -->|fresh census, in memory| M[Monitor verdict]
  W -->|two rows| S[stored summary]
  S -->|read only| R[footer, Admin, status, MCP, Events]
```

**Not decided here:** the meaning of any count, the queue selection, the presentation of the numbers, and the migration number.

## Cost

Estimates from the figures above, not measurements.

| | Rows a day |
| --- | --- |
| Rows written by the writer | about 48 (two rows, 24 ticks); under 200 at a 15-minute maximum age |
| Catalogue group computation | about 360,000 read |
| Queue group computation | no additional read at 60 minutes or more: it is the Monitor's census, about 21.6 million, which stays. Below 60 minutes each extra computation adds about 0.9 million |
| Removed: footer recomputation | about 10.5 million read |
| Removed: census per status, MCP and Runner read | about 0.9 million read per call |
| Added: display reads | at most two rows per call |

## Retired live paths

Removed in the implementation, once the table is applied and both rows exist in production:

- the footer's catalogue collection and coverage computation (`footerCollection`, `canonicalCoverageSummary` over the loaded catalogue, and the reads that only feed them);
- the footer's and Admin's `queue_census_not_computed` and `census: not_read` answers for counts;
- the census behind the status routes, the diagnostic overview and the MCP tools;
- the catalogue load of the run Event snapshot.

Until then the present paths stay as they are. This temporary state ends with that removal, which is part of the same work.

## Alternatives considered

- **Keep computing on read, with a short cache.** Cost still depends on the number of readers and isolates, and the footer still cannot afford the queue.
- **Recompute only when something changed.** Changes come from many writers (admissions, metadata, programme, ratings, runs, profile), and some counts change by time alone (retry expiry, the programme window). A missed signal leaves a wrong number for good, so a maximum-age recomputation would be needed anyway. With hourly programme, Discovery and prediction activity, few hours would be skipped. At most it would save the catalogue group, about 360,000 rows a day.
- **Trigger-maintained counts** ([ADR 0309](0309-footer-person-counts-are-trigger-maintained.md)). Rejected: freshness and eligibility depend on the profile, time and a code verdict, which triggers cannot express, and triggers would add cost to every watched write.
- **The Monitor judges from the stored row.** It would save census runs only with a maximum age above an hour, and a stall could then be hidden or falsely raised by an old eligible count.
- **A computation less often than hourly.** Cheaper for the catalogue group only, unless the Monitor also stops computing its own census.

## Consequences

- Footer and Admin can show queue volumes. A change (a film marked watched, a finished run) can take up to the maximum age to appear.
- Status reads of the Runner become approximate. Selection, manifests, submits and leases are unchanged and exact.
- The `catalogue` group counts current predictions from the view index, the `queue` group from the prediction pointers. The two need not add up.
- The hourly tick gains one more step. The implementation must keep it from running beside the other heavy hourly work.
- One new table. Its number is assigned by the owner; the apply is a separate owner operation approval.
- This amends ADR 0245 (display counts are persisted as a summary; selection still stores nothing) and ADR 0302 decisions 1 and 2 (the footer reads stored counts; no counting pass per footer read).
- It also amends [ADR 0113](0113-prediction-runner-advances-persisted-queue.md) decision 5 (an Event's coverage comes from the summary and `predictionGain` is no longer computed) and [ADR 0303](0303-owner-pause-of-background-work.md) (the summary step, like monitoring, is not held by the pause).

## Owner choices

The choices of the approval source:

| Choice | Decision |
| --- | --- |
| One stored summary, amending ADR 0245 and ADR 0302 | accepted |
| Recomputation | hourly to start, the interval configurable |
| Where the interval is set | an owner setting in Admin |
| Numbers that stopped updating | shown with their as-of time |
| Watched, rated and Watchlist counts | from the summary |
| Coverage gain in run Events | removed |
| Owner's "stop all" | does not stop the summary |

The Monitor judging from its own fresh census, the stale threshold and the marking of a previous profile version are engineering choices of this record.

## Recovery and migration boundary

The table is new and additive; no existing data changes. Reverting the code restores computation on read; the rows are then unused. Numbering and applying the migration need the owner. This record authorizes no production operation.

## Evidence

- **Original decision:** [Product Owner decision, 2026-12-26](https://github.com/vladimino/iptv-watchlist/pull/2390#issuecomment-8103010234).
- **Implementation:** none.
- **Dated verification:** none. Code paths were read on `main`; the row and call figures were supplied with the request.
- **Uncertainty:** daily calls of the census-running status reads; D1 cost and Worker CPU time of the computation inside the scheduled handler.

## Follow-ups

The cost of the hourly census itself (about 21.6 million rows a day) is not reduced by this record.

## Amendment 2026-12-27: the Monitor reads no census

**Status:** Proposed, 2026-12-27 (AIR-1223). The owner decided it in the delivery chat: all three indicators have one source, the footer's, and a quota stop is not a problem to report. **Approval source:** pending; the Delivery Controller records the decision on the pull request that adds this amendment, and it is linked here before merge.

Decision 5 (the Monitor judges predictions from the census) is superseded by the amendment of the same date in [ADR 0182](0182-prediction-progress-policy-shared-by-footer-and-monitor.md). The hourly census for the stored counts is unchanged.
