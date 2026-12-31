# ADR 0322: Airing rarity is a derived per-Film projection of the airing history

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-29  
**Approval source:** [Product Owner decision, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2517#issuecomment-8203794056) (2026-12-30, Europe/Madrid; selected option: the record as written, with coverage option D: earlier days with Discovery rows in history count as covered)  
**Related work:** [ADR 0291](0291-notification-center-reconciles-one-notification-per-film-episode.md), [ADR 0298](0298-airing-history-is-one-compact-row-per-broadcast-slot.md), [ADR 0314](0314-old-published-epg-generations-lose-their-content-rows.md), [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), [ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)  
**Supersedes:** None (amends ADR 0291 sections 4 and 8)  
**Superseded by:** None

**Amended by ADR 0333:** [ADR 0333](0333-the-owner-corrects-the-title-match-of-one-airing.md) (Accepted 2026-12-31; accepted design only, not implemented) amends section 5: the owner answer writes history in one batch that raises `repair_epoch` and marks rows `stale`, and is refused while `repair_run` is set.

## Context

The owner wants a "rare guest" property of a Film: it is scheduled seldom. It applies to the whole catalogue, filters the Watchlist and the Finds, and is a reason for a notification. ADR 0291 section 8 designed the notification reason and left its thresholds and data source open.

Owner directions already given: a separate derived D1 projection keyed by canonical `film.id`; one fill, then maintenance when shows change, with no new cron, queue or process; the whole catalogue; distinct Europe/Madrid days, not slots; a 60-day window; rare means at most 5 days. The projection is not an authority. The "exceptional find" reason does not change.

Facts read on `main` while writing:

- `airing_history` (ADR 0298) has one row per `(channel_id, start_ms)`, a nullable `canonical_film_id` and the indexes `(canonical_film_id, start_ms)` and `(start_ms)`. The publish pointer batch copies the outgoing run's slots that started by that run's `published_at`. A publication does not fail when that statement fails.
- The late binder and the identity correction change the pinned run only; the correction runs after its own fenced batch, not inside it.
- `mergeFilms` writes `film_redirect` and re-points no show or history row. A moved external-id claim can leave an attachment stale.
- Coverage is not stored per channel or per day. The only derivation is the global covered-day set of the notification step, from published and replayed generation headers. ADR 0314 pruning keeps the headers.
- The Finds page chooses Films in SQL with a `LIMIT`; the Watchlist read has no `LIMIT`.
- The "exceptional find" requires a known show of the Film (stored past, current or future) both in code and in ADR 0291 section 4. The owner perceives it as discovering an interesting Film regardless of a show. That difference is recorded here and is not changed.

## Decision

Accepted. Nothing here is implemented, applied or activated.

### 1. Definitions

- **History slot:** a slot that had started when a publication was made: the rows of `airing_history`, united by `(channel_id, start_ms)` with the pinned run's rows with `start_ms <= published_at` (the pinned row wins the slot). A row counts for a Film only when it is accepted (the same source-reference check as ADR 0291 history) and the Film is its canonical Film after redirects.
- **Airing day:** a Europe/Madrid day on which at least one history slot of the Film started. Several slots or channels on one day are one day.
- **Window:** the 60 Madrid days ending with today.
- **Rare:** at most 5 airing days in the window.
- **The current programme is separate.** A future or running show makes an opportunity; it adds no airing day until it is history.

The property states "no more than 5 known airing days". It never states that a Film was not broadcast.

### 2. Parameters

| Parameter | Value | Kind |
| --- | --- | --- |
| Window | 60 days | owner decision |
| Rare threshold | 5 days, fixed | owner decision |
| Minimum covered days in the window | 45 | owner decision |
| Coverage of earlier days | from Discovery rows in history (below) | owner decision |
| Gap between rare episodes | the owner setting `reminder.gap_days` (default 14, range 14 to 90) covered days | owner decision |
| Two notification settings | both on by default, silent from activation | owner decision |

**Covered day.** Coverage is global, not per channel, counts only days up to today, and starts no earlier than the first day of the stored history. Let `strict_from_day` be the Madrid day of `published_at − 72 h` of the first `published` generation that carries the Discovery replay mark.

- **From `strict_from_day` on:** the day lies inside `[published_at − 72 h, published_at]` of a `published` generation with the replay mark.
- **Before `strict_from_day`:** `airing_history` holds at least one row with `basis = 'discovery'` whose `start_ms` falls on that Madrid day. Such a row is a slot Discovery assigned that was copied to history. Whether the slot has a canonical Film does not matter.

The boundary is read from the retained generation headers. The earlier covered days cannot change through publications, so the fill computes them once, by probes on `airing_history_by_start`, and stores them in the state row.

**Limits and accepted risk.** One Discovery row shows that Discovery reached that day, not that its replay was complete, nor that every channel is present. A day with no such row stays uncovered even if it was processed. Missing airings make a Film look rarer, so a Film can be **falsely rare** and can get a wrong "first known" or "returned" notification. The owner accepted this risk for an earlier start.

**Earliest readiness.** The stored history begins on 30 October 2026 ([dated backfill report](../evidence/d1-migration/air-1132-0106-apply-and-backfill-2026-12-25.md)), and the replay mark exists since 21 December 2026. If enough days in between have a Discovery row, the projection can be reliable as soon as the fill completes; how many do is not measured. Otherwise it becomes reliable when 45 covered days accumulate, no later than the marked generations alone would give (about the end of January 2027).

This is **not** the ADR 0291 coverage, which the notification episodes keep using: that rule extends each marked generation to its latest show start (future days included), counts nothing for a kept generation that has documents but no show rows, and has no earlier-day rule.

**Incomplete coverage.** With fewer than 45 covered days the property is `unknown`. From 45 to 59 the threshold stays 5, so an uncovered day can only hide an airing and make a Film look rarer.

### 3. Storage

Illustrative, not approved DDL; no migration number is assigned by this record.

| Table | Content |
| --- | --- |
| `film_airing_rarity` | `film_id` primary key; `recent_days` (the up to 6 latest distinct airing days); `latest_day`; `rare_from`; `stale`; `held_episode_at`, `held_state` (`rare`, `not_rare`, `unknown`), `held_until`, `held_from_day`, `held_previous_day`; `revision`. One secondary index, on `latest_day` |
| `film_airing_rarity_state` | one row: fill cursor and completion, `activated_at`, `history_since`, `last_success_at`, `maintained_published_at`, the detection cursors and target, `needs_refill`, `repair_run`, `repair_epoch`, `strict_from_day`, `early_covered_days` (at most the dates before the boundary) |

`rare_from` is `NULL` when there are fewer than 6 stored days, otherwise the 6th latest day plus 60 days. The Film is rare on a day `today` exactly when `rare_from IS NULL OR rare_from <= today`. **Ageing needs no write.** A raised threshold or a longer window needs a new fill.

A row exists for every Film with at least one airing day. The step also inserts a row with no days when a Film without one needs an episode snapshot (a first known airing). No slot, channel or title is copied, and there is no second history.

**Keeping the property through a run of shows.** The episode is the existing `film_show_episode` of ADR 0291; no second lifecycle is added. When the maintenance step sees an `episode_at` other than `held_episode_at`, it evaluates the rule **as of before the episode**. A **silent** episode (baseline, continuation or rebaseline) can carry the pass time as `episode_at`, so its real start is not known: unless a snapshot was already taken for the same `episode_at`, `held_state` is `unknown` and `held_from_day` is `NULL`. Otherwise `held_from_day` is derived from the episode, not from when the step runs: the earliest day, among history and current shows with a start at or after `episode_at − 72 h`, but no later than the Madrid day of `episode_at`; with none, that day. A first snapshot taken late therefore does not count the episode's own days. The airing days are those in the 60 days before it. The snapshot needs at least 45 covered days among the 60 before `held_from_day` (the same minimum as for the window); with fewer, `held_state` is `unknown` and gives no hold. Otherwise it is `rare` or `not_rare`; only `rare` sets `held_until`, to `held_from_day` plus 60 days. `held_previous_day` is the latest airing day before `held_from_day`, or `NULL`.

`held_from_day` is fixed for the episode, but every recompute of the row (a changed or `stale` row, a merge) evaluates the snapshot again from the facts then stored. A repair or correction that adds earlier days therefore ends a hold that was wrong. The episode's own days are never part of it.

The episode's own airings therefore do not remove the property while the episode is current (`last_show_start_ms >= now − 72 h`), for at most 60 days. A Film with an active anticipation opens episodes after 3 covered days (ADR 0291 amendment 4); its snapshot then moves with each and may include the previous run.

### 4. Read contract

The answer is `rare`, `not_rare` or `unknown`. A reader first decides, once per request, whether the projection is **reliable**: the fill is complete, `needs_refill` is not set and `maintained_published_at` is at most 60 days old, no history repair is in progress (`repair_run` is `NULL`), `last_success_at` of the maintenance step and of the notification pass are each at most 48 hours old, and the window has at least 45 covered days. Otherwise every Film is `unknown` and a rarity filter answers unavailable, not an empty list.

A Film with no known airing day and no known current or future show is `unknown`: something never scheduled is not presented as a rare guest. A show row whose key resolves to no canonical Film is also `unknown`; the absence of a projection row never makes it rare.

A Film whose row is `stale` is `unknown`: never `rare` or `not_rare`, and it gives no notification reason.

When reliable, any other Film is rare when either `rare_from` allows it, or `held_episode_at` equals the current episode's `episode_at`, `held_until >= today` and the episode is current. If `rare_from` does not allow it and the current episode's snapshot is `unknown`, the answer is `unknown`, not `not_rare`. A resolved Film with a known current or future show and no row has no known airing day and is rare (first known appearance). A survivor whose retired id still has a row is `unknown` until that row is folded in (probe by `film_redirect_by_target`). A removed Film (ADR 0311) is excluded by the existing rule.

**The filter is a predicate of the statement that selects the page, before its `LIMIT`**, on the canonical Film id of the show (in the Finds, the Film whose TMDB claim keys the row). The Watchlist, which has no `LIMIT`, reads the same answer by primary key. Filtering after the limit is forbidden. The prediction floor, last-chance and other filters are unchanged and combine with it. No GET writes.

### 5. Maintenance

One level-triggered step on the existing hourly invocation, after the notification reconciling step, with its own catch. No new cron, queue, process or hook in a writer. It detects changes of airing days **from the history itself**; the published window is read only for current and future shows and their episodes. The observed days are those of `airing_history` rows with `start_ms >= maintained_published_at − 72 h` (index `airing_history_by_start`) united with the pinned run's started rows. A capture made after the last successful pass comes from a run published no earlier than that, so its slots are inside this range however long the step was not running. It recomputes **only the affected Films**:

| Change | How the step sees it |
| --- | --- |
| Publication and history capture, also during a missed period | A candidate Film whose observed days would change its `recent_days` |
| Late Discovery row, late binding | The same, from the pinned started rows |
| Correction or reassignment | Old Film: a candidate through the `latest_day` index, with a stored day no longer observed. New Film: a new day |
| Capture that overwrites a slot's Film | As a correction: history changes only inside the outgoing run's 72-hour archive |
| Merge | A `film_redirect.from_id` that still has a row: recompute the survivor over its family, delete the retired row |
| New episode | `episode_at` differs from `held_episode_at`; the row is inserted if absent |
| Removal (ADR 0311) | No write; hidden at read, restored as it was |

**Candidates and evaluation.** Three sources give candidate Films: the history range and pinned started rows; the rows with `latest_day` on or after the range start; and the `stale` rows, including newly inserted ones with no days. All **must be paged**, with cursors and the target publication stored, so that a long outage is finished over several passes. A page only names candidates. Whether a stored day is no longer observed is decided **per Film over the whole range**, read by `(canonical_film_id, start_ms)` with the pinned started rows, never from one page.

If `maintained_published_at` is more than 60 days old, the step sets `needs_refill`; only a completed fill clears it.

A recompute reads the Film's family by `(canonical_film_id, start_ms)` over the window, the pinned started rows, the latest earlier day and, for a snapshot, the 60 days before `held_from_day`. Every write of the step or the fill, cursors included, is a compare-and-set that requires `repair_run IS NULL` and the `repair_epoch` read before computing, and for a row also its `revision`. `maintained_published_at` and `last_success_at` advance only when the whole range and its candidates are done; a failed page is repeated from the cursor.

**Missed capture.** A publication that omitted the history statement loses nothing while the slots are in a later run's 72-hour archive, as ADR 0298 states; beyond that the days are lost, which errs towards rare. **EPG is never blocked:** the step is outside publication and Discovery, and its failure only makes the answer `unknown` after 48 hours. Between a change and a completed pass the previous value can be served. The lag is normally one pass interval but is bounded only by the 48-hour reliability gate; that is accepted.

**Out-of-band history writers.** The attach repair (apply and revert) and the history backfill change rows the step may not compare. Once the projection tables exist, every such writer follows one protocol, which the existing tooling does not implement and must be extended with:

1. Before its first history write, set `repair_run` to its run and raise `repair_epoch`. It refuses to start while another run holds the state.
2. While the state is set, every answer is `unknown`, there are no rare reasons, and the step and the fill write nothing. The step never clears it.
3. After its last history write, mark every affected Film's row `stale` with a `revision` bump (inserting missing rows) and, if it wrote days before `strict_from_day`, compute `early_covered_days` again.
4. Only then clear `repair_run`.

An interrupted run leaves the state set; only a repeat or revert of that run, which covers all the Films it touched, takes it over and finishes. The step then recomputes the stale rows.

**Claim moves** have no such writer: a day wrongly counted or left out stays until the row is recomputed for another reason, or until that day leaves the window, at most 60 days after it; a snapshot taken from it lasts at most until its `held_until`. Pruned generations need nothing: their slots are in history and their headers stay (ADR 0314).

### 6. Fill

The fill first stores `strict_from_day` and `early_covered_days`, and is not complete without them.

**Precondition:** history slots with no canonical Film are attached where identity is proven, by a separate repair with its own approval. Unattached slots make a Film look rarer than it is.

The fill walks Films in bounded pages with a stored cursor, run by the same step once the owner approves it. Pages and maintenance compute from the same facts and write by compare-and-set, so a concurrent pass cannot be overwritten by an older page. The fill is complete only after a maintenance pass has covered every publication since it started. A repeated page changes nothing. No catalogue-wide aggregate is run: the pages produce the calibration counts.

### 7. Notifications (amends ADR 0291 sections 4 and 8)

Two reason kinds, two independent settings. Both use the existing unit: one notification per Film and episode, with merged reasons.

| Kind | Film | Also required |
| --- | --- | --- |
| `rare` | in the current Watchlist; watched Films included (rewatch) | rare rule below |
| `rare_find` | not in the Watchlist and unwatched | the existing "exceptional find" thresholds (default 4.5, or 4.0 with high confidence) and the rare rule |

**Rare rule:** reliable projection; a non-silent episode opened after the kind became effective; the snapshot of this episode is `rare`; and either `held_previous_day` is `NULL` (**first known**) or at least `reminder.gap_days` covered days lie strictly between it and `held_from_day` (**returned**). The reason stores which of the two, and the days counted.

- The 3-day anticipated gap never shortens the rare gap. An episode opened by it gets no rare reason unless the full gap is also met.
- A late prediction or fill adds the reason to the current episode from its snapshot. An `unknown` snapshot gives no reason; it changes only when the row is recomputed (late attachment, repair, merge, fill), and then the reason may be added. A reason already given is not withdrawn if a recompute ends the hold.
- Each kind is once per Film episode, kept across merged episodes; `rare` and `rare_find` count as one class, so a Film that moves into the Watchlist is not told twice about one episode. It may repeat in a later rare episode.
- The once-per-Film `find` does not suppress `rare_find`; both can sit in one notification.
- **No historical flood.** A kind becomes effective at the latest of the notification baseline, `activated_at` of this projection and the setting's `enabled_at`. A missing setting row means on, but never earlier than `activated_at`. Re-enabling moves `enabled_at`; nothing is backfilled. A rebaseline after a pause stays silent.
- The notification routes must treat both kinds as their own types, not as another kind.
- Unreadable rarity, Watchlist, Personal or Predictions skips that kind for the pass.

### 8. Contract examples

Reliable projection unless stated.

| Case | Result |
| --- | --- |
| 5 airing days in the window | rare |
| 6 airing days | not rare; rare again on the 6th latest day plus 60 days, with no write |
| A day leaves the window | decided by `rare_from` at read |
| Five channels on one day | one airing day |
| No row, a future show | rare; after a notification-eligible episode, first known |
| Never scheduled: no day, no current or future show | `unknown` |
| Show key resolves to no Film | `unknown`, never rare |
| Row marked `stale`, not yet recomputed | `unknown`; no rare reason |
| Step off for 5 days, 6th airing day captured meanwhile | found in history by the next pass; `unknown` in between once 48 hours passed |
| Attach repair adds earlier days during a held run | snapshot evaluated again; hold ends if more than 5 |
| Hourly pass during a history repair, or after an interrupted one | every answer `unknown`; nothing written by the step |
| Film in a silent baseline episode, 6 or more days | `unknown`; no rare reason |
| Fill incomplete, or 44 covered days | `unknown` |
| Unmarked earlier day with one Discovery row in history | covered |
| Unmarked earlier day with only non-Discovery rows | not covered |
| Day after `strict_from_day` with Discovery rows but no marked generation over it | not covered |
| A future show that is then cancelled | no airing day; the episode still counts it as known (ADR 0291) |
| Film attached late, earlier slots unattached | looks first known or rarer until the slots are attached |
| Merge of A into B | B `unknown` until the pass; then B counts both sets of days |
| Same publication applied again | no write |
| A 10-day run of a returned rare Film | stays rare through the episode, although its days now exceed 5 |
| The show ends, no next one | hold ends; `rare_from` alone decides |
| Prediction arrives after the episode opened | reason appended to the same notification |
| `find` already given, new rare episode | `rare_find` given; no second `find` |
| Return after 13 covered days | no rare reason |
| Kind disabled, then enabled | only later episodes |

## Alternatives considered

| Alternative | Why not proposed |
| --- | --- |
| Compute at read from `airing_history` | Before the Finds `LIMIT` it needs, for every candidate Film, a family walk, claim checks, the pinned union and distinct Madrid days (day bounds bound as instants, since SQLite has no time zones) over 60 days. A full-catalogue aggregate already exceeded the D1 CPU limit. It is possible for the Watchlist alone; one rule for both readers is preferred. Its page cost was not measured |
| Store only a count or a flag | Ages wrongly without periodic writes |
| Proportional threshold, `floor(5 × covered / 60)` (3 at 45) | Assumes airings are spread evenly over days, which is not known, and changes a Film's answer when coverage moves |
| Count only days covered by replay-marked generations | Fewer false "rare" answers, but reliable only about 45 days after the first mark; the owner chose the earlier start |
| Hooks in each writer | ADR 0291 rejected them; every new writer could miss one |
| Dirty queue or a new scheduled process | New control state and a new failure mode; the affected set is derivable |
| An own episode table | A second episode lifecycle beside `film_show_episode` |
| Compute the property only inside the notification pass | The filters need it before their `LIMIT` |

## Consequences

One row per Film with history and one state row. Writes: rows whose latest days or episode change, including the index write; not measured. Reads per pass: the history range since the last successful pass (normally about three days of slots) and the pinned started rows, the `latest_day` range, each candidate's rarity row and its history over that range, and the full recompute of changed Films only. Out-of-band history writers carry the repair protocol. Page reads add primary-key probes. The property depends on the notification step for the hold. It can overstate rarity (unattached slots, missed captures, uncovered or only partly processed days, excluded channels) and never proves absence. The earlier-day probes run once per fill or repair, at worst reading every history row of each earlier day without a Discovery row; not measured. No reader, writer or table is retired.

## Recovery and migration boundary

| Phase | Content | Separate owner approval |
| --- | --- | --- |
| 1 | Schema | Production apply |
| 2 | Maintenance, fill, the repair protocol in the history writers, and tests, delivered inert | Routine delivery |
| 3 | Attach repair of history (precondition) | Its own production write |
| 4 | Fill and calibration | Production write |
| 5 | Filters | Routine delivery; unavailable until reliable |
| 6 | Rare notifications (`activated_at`) | Activation |

**Sufficient evidence before phases 5 and 6:** fill complete; the remaining unattached share of history measured and recorded; at least 45 covered days, with the number of earlier days counted from Discovery rows recorded; a sample of Films, including ones at 5 and 6 days, a merged one and a corrected one, recomputed independently with the same answers; the cost of a pass and of a filtered page measured within runtime limits; the share of rare Films in the Watchlist and the Finds, and the expected number of notifications, shown to the owner. A failed criterion keeps the property `unknown`.

Code revert leaves the additive tables; they can be refilled from the authorities.

## Evidence

- **Original decision:** [Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2517#issuecomment-8203794056).
- **Implementation:** none.
- **Dated verification:** as reported by the Coordinator, not reproduced by the author. History from 30 October to 28 December 2026: 489 Watchlist Films, 421 with known shows, 69 of those on at most 5 days. A simulation for 14 to 28 December with 5 of 60 and gap 14 gave 23 returns and 23 first appearances; it counted calendar days and is an approximation. A later read-only calibration (29 December) found 6,379 history slots with no canonical Film, including 104 slots of 30 Watchlist Films, so these figures are under-attached.
- **Uncertainty:** notification volume, pass and page cost, the number of earlier days with a Discovery row, and per-channel gaps are not measured. A catalogue-wide aggregate hit the D1 CPU limit.

## Follow-ups

Delivery follows the phases above.
