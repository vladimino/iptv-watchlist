# ADR 0291: Notification Center records one notification per Film availability episode, produced by one reconciling step on the hourly tick

**Status:** Accepted  
**Original decision date:** 2026-12-24  
**Recorded at:** 2026-12-24  
**Approval source:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2106#issuecomment-8028313110) (2026-12-24, Europe/Madrid; selected option: the record as written at `6d7f6360`, with one interface condition since moved out by Amendment 1)  
**Amendment 1:** Accepted 2026-12-25, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2260#issuecomment-8063416254): interface appearance removed from this record  
**Amendment 2:** Accepted 2026-12-25, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2273#issuecomment-8065128967): how long a notification is shown and counted  
**Amendment 3:** Accepted 2026-12-25, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2273#issuecomment-8065128967): no `person` reason for a Watchlist Film  
**Amendment 4:** Accepted 2026-12-25, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2289#issuecomment-8070045184): a shorter episode gap for a Film with an active «Особо жду» subscription  
**Amendment 6:** Accepted 2026-12-28, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2495#issuecomment-8160682411): a read notification is shown for 24 hours  
**Amendment 7:** Accepted 2026-12-30, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2517#issuecomment-8203794056): rare guest, ADR 0322 (not implemented)  
**Amendment 8:** Accepted 2026-12-30, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2601#issuecomment-8229229807)
**Amendment 9:** Accepted 2026-12-30, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2605#issuecomment-8230206696)
**Related work:** [AIR-1012](https://trello.com/c/FnrrjF0f); [ADR 0285](0285-anticipated-films-are-a-separate-owner-preference.md) («Особо жду»), [ADR 0114](0114-film-availability-lifecycle.md), [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md), [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md), [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md), [ADR 0107](0107-get-head-read-side-effect-boundary.md)  
**Supersedes:** None  
**Superseded by:** None

## Context

The owner wants a personal feed of viewing opportunities, separate from Events and the Monitor, for four scenarios: «Особо жду», favourite persons, rare guest and exceptional find. A fact that makes a Film notable can arrive at different times: an EPG publication, a later Discovery assignment or identity binding, a later credit, a later prediction, or an owner click.

Facts verified on `main` while writing:

- A published run moves `published_epg_authority.programme_run_id` only for phase `published` (`commitPublish`, `src/published-epg.js`); a withheld run does not. Discovery rows arrive after publication, and the write-once mark `published_epg_generation.discovery_replayed_at` records that the pinned run completed its replay lap (`markRunReplayed`, `src/discovery-authority.js`). The column exists only since migration 0091, so earlier generations carry no mark.
- Show rows carry a nullable `canonical_film_id`, attached only since the ADR 0248 E3 activation on 8 December 2026; rows are never re-pointed on a Film merge, and a stale attachment must be excluded at read. `readGuideWindow` (`src/availability-reader.js`, the «Программа» window, `guide: true`) applies these rules over the 7-day future and the ADR 0267 carried rows.
- The publish commit deletes show rows only when it replaces the programme of the same run. No writer prunes earlier generations today, and no contract promises that they stay.
- «Особо жду» has one shared active predicate, `ACTIVE_ANTICIPATION_SQL` (`src/film-anticipation.js`); consumption is derived at read time.
- `film_person_credit_record.observed_at` is source evidence time and is not a reliable "new credit" marker.
- `mergeFilms` (`src/canonical-mutations.js`) deletes the retired Film row, so a foreign key to `film` from new tables would need a merge hook.

## Decision

Accepted for implementation of this scope; it authorizes no production operation (migration apply, flag activation or data write).

**Delivery stages (owner direction, 24 December 2026).** Notifications for already built components come first. **Person subscriptions do not exist today: they are new functionality**, designed in this record and delivered second.

| Stage | Scope | Contains no |
| --- | --- | --- |
| 1 | Inbox, history page, settings; kinds `anticipated` and `find`; five tables | Person table, Person kind in settings or UI, Person routes, Person bell |
| 2 | New Person bell (subscription storage, API, UI) together with the `person` reason; its own additive migration | change to stage 1 tables |
| Later | `rare` (section 8) | |

Every `person` rule below applies from stage 2 only.

### 1. Unit: one notification per (Film, availability episode)

A notification belongs to one Film and one episode. Reasons are rows under it and are appended as they become true. No notification per show, channel, person or sync.

### 2. Producer: one level-triggered reconciling step

`reconcileNotifications` runs as an independent promise with its own catch on the existing hourly cron (`0 * * * *`). It adds no cron, Scheduled Task, queue, EPG producer or hook in any writer. Each pass reads the current facts and inserts what is missing; unique keys make repeats, retries, restarts and overlapping passes harmless. A missed pass is repaired by the next one.

Input is `readGuideWindow` (`guide: true`; validated shows by surviving `film.id`): every known show of the publication from `now − 72 h` to the stored future (7 days, the «Программа» horizon), including the ADR 0267 carried rows. The 24-hour `readAvailabilityWindow` default is not the input. A future show is enough.

```mermaid
flowchart LR
  tick["Hourly cron tick"] --> rec["reconcileNotifications"]
  win["Published EPG window<br/>by film.id"] -->|known shows| rec
  own["Anticipation, Person subscriptions,<br/>Watchlist, Personal, Predictions, credits"] -->|read only| rec
  rec --> ep["Episode state<br/>one row per Film"]
  rec --> note["Notification and reasons"]
  note --> api["GET feed: read only"]
  api --> ui["Inbox and history page"]
  ui -->|explicit POST| state["Read state, settings, Person subscription"]
```

### 3. Episodes: "no known show", never "absent"

`last_show_start_ms` is the latest known show start of the Film. Every successful pass (not only publications) sets it to the maximum of its stored value and the starts of the Film's accepted shows in the window, **future shows included**. It never moves back.

A new episode opens when the earliest current show starts later than `last_show_start_ms` and **both** hold:

1. no accepted attached show of the Film (or of a Film merged into it) is stored between the two (indexed probe on `published_epg_show_by_film`); and
2. at least **14 covered Madrid days** lie strictly between their Madrid days (owner decision: 14 days without a known show, counted by successfully published programmes).

**Covered days are the days a successful programme spans, not the days it was published on.** A generation counts when its phase is `published` and `discovery_replayed_at` is set. It covers every day from the day of `published_at − 72 h` to the day of its latest show start (read from `published_epg_show_by_generation`; the stored future is at most 7 days). A day is covered when any counted generation covers it. A failed, withheld or not yet replayed run adds nothing, and one missed day is normally covered by its neighbours. Generations from before migration 0091 carry no mark and count for nothing, which errs towards silence.

Example: the last show is on 1 January, and the publication of 9 January lists a show on 16 January. Daily publications cover 2 to 15 January, so the gap is 14 covered days and the episode opens on 9 January, although no publication exists yet for 10 to 15 January.

Every episode row has `episode_at`, its identity, and a `silent` flag. A new episode takes as `episode_at` the `published_at` (else `created_at`) of the pinned generation in which the pass first sees it, **not the pass time**. A bell set after that publication therefore never notifies about it, even if it was set before the next tick. The residual: a show assigned or attached late in that same generation is also silent for a bell set in between. A silent row from a baseline or a continuation takes the pass time.

A Film with no episode row is checked the same way against stored history. With no earlier attached show it opens its first episode; history before 8 December 2026 is unknown, so "first" means first known.

The result is never a statement that the Film was absent. A show that is unattached or stale is unknown; a long-unattached Film that becomes attached can therefore look new. A cancelled future show still counts as known, which errs towards silence.

```mermaid
stateDiagram-v2
  [*] --> Silent: baseline or continuation
  [*] --> Open: first known show
  Silent --> Open: 14 covered days with no known show
  Open --> Silent: rebaseline after a pause
  Open --> Open: repeat, sync, new generation, late binding
  Open --> Open: 14 covered days with no known show, next episode
```

`Silent` is a row with `silent` set: it produces no `anticipated`, `find` or `rare` reason. A `person` reason still applies to it (section 4).

### 4. Reasons

A reason is added to the Film's current episode only while the Film has a known show. `anticipated`, `find` and `rare` also require an episode that is not silent and whose `episode_at` is later than the type's effective enabled time (the later of the baseline time and the setting's `enabled_at`). `person` requires neither: it describes what is in the programme now (owner decision).

| Kind | True when | Extra rule |
| --- | --- | --- |
| `anticipated` | the Film is in `ACTIVE_ANTICIPATION_SQL` | `episode_at` later than `subscribed_at`: the bell is silent for shows already listed |
| `person` | a subscribed Person has an `actor` or `director` credit on the Film | unwatched only; not in the Watchlist (amendment 3); applies to a show already listed at subscription time |
| `find` | prediction rating ≥ 4.5, **or** ≥ 4.0 with confidence `high` (owner decision); no positive watched evidence; not in the Watchlist | at most once per Film, ever |
| `rare` | Film is in the current Watchlist and the episode follows a long gap | designed, **not enabled**; see section 8 |

- **Watched evidence** is any viewing, rating or watched fact in the Personal authority. Absence of a fact is not proof; such a Film counts as unwatched.
- **Predictions** are read through the Predictions authority-routed reader; this record neither chooses an authority nor calls a model.
- **Watchlist** is read through the ADR 0186 authority.
- If one authority cannot be read, its reason kinds are skipped in that pass and added by a later one. Nothing is inferred from an unavailable read.
- **Consumption and unsubscribe.** A new viewing or a removed subscription stops new reasons at the next pass. Existing notifications and reasons stay. A new bell subscription has a new epoch and never notifies about an already open episode.
- **Subscribing to a Person** notifies at once about their unwatched Films already in the programme that are not in the Watchlist, one notification per Film episode. The POST commits the subscription and then runs the same step for that Person, best effort; the hourly pass is the retry, so no pending marker is needed. The POST step never writes `notification_pass` (`baseline_at` or `last_success_at`): only a full hourly pass does, so a subscription cannot complete the baseline or hide a pause. The condition is a state, so a late credit for a Film already listed notifies too. Where the Film already has a notification for the episode, the reason is appended to it. The unique reason key makes retries harmless, and **unsubscribing and subscribing again repeats nothing** in the same episode. Before the baseline, or when the last pass is older than 48 hours, the POST run does nothing and the next passes do the work.
- **Disable and re-enable** a type: no reasons while disabled. For `anticipated`, `find` and `rare`, re-enabling moves `enabled_at` to now, so nothing is backfilled. For `person`, re-enabling notifies about subscribed Persons' unwatched Films then in the programme that have no such reason yet.
- Every available type is **on by default** (owner decision): two in stage 1, `person` from stage 2; a missing setting row means enabled.

### 5. First launch and pauses

**Baseline precondition:** the pinned run is marked replayed and the window reader answers `ok` or `partial`. `partial` is accepted: `ok` requires every row of the run to be attached and will practically never occur. An `unavailable` answer writes nothing.

The baseline pass records every Film with a known show as `Silent` and only then writes the `notification_pass` row with `baseline_at` and the pass time. **That row, not any setting row, means the baseline is done** (a settings POST can create setting rows before the first tick). The baseline pass writes no notification; `person` reasons apply from the following passes. The measured 4 eligible "4.0 high" Films of 24 December are therefore not announced. A Film already in the programme at launch gets no `anticipated` or `find` notification until a new episode. Rows attached later within the baseline generation are silent too, because that generation was published before `baseline_at`.

**Accepted leak:** a Film that was in the programme at launch but stayed unattached or stale through that generation has no row. When a later generation shows it attached, it looks like a first episode and can notify once, only if it also has a reason. How many such Films exist is not measured. Holding back all first episodes for 14 days would silence real ones, so this record does not.

**Pause (flag off, outage, reader unavailable):** `notification_pass` stores the time of the last successful pass. If it is older than **48 hours** (provisional), the next pass is a silent rebaseline, only when the baseline precondition holds. For every Film with a current show it advances `last_show_start_ms` and sets `silent`; where the gap rule of section 3 is met it also sets a new `episode_at`, otherwise it keeps it. It creates missing rows as silent, writes no notification or reason, and stores the pass time. A Film with no show at that moment keeps its row, so it may still collect reasons if it returns within the same episode. Turning the flag on again cannot flood: appearances during the pause are not announced by the bell or as finds. The exception is bounded by the subscriptions: later passes add `person` reasons for subscribed Persons' unwatched Films then in the programme that have none for that episode.

Delivery is inert: a temporary Worker flag `NOTIFICATIONS` (default off, registered with its removal card) gates the step and the UI, after the schema apply.

### 6. Read state

Read state is per notification, stored in D1, shared by all devices. Only an explicit action changes it: mark read, mark unread, mark all read (bounded by the newest notification the client has seen). Opening the dropdown or a Film changes nothing. A reason appended to a read notification leaves it read and stays distinguishable as added later (owner decision).

The unread count counts unread notifications, not Films, shows or reasons.

### 7. Persistence

Additive tables; no migration number is assigned by this record. Names are indicative. Stage 1 has five tables; stage 2 adds `person_subscription` in its own migration. `kind` columns carry no `CHECK` list, so stage 2 alters no stage 1 table.

| Table | Key and content | Why it cannot be computed |
| --- | --- | --- |
| `film_show_episode` | `film_id`; `episode_at`, `silent`, `last_show_start_ms`, `merged_episode_ats` (nullable, set only by a merge) | Stable episode identity, the launch baseline and late reasons. Recomputing it needs an unbounded history that nothing promises to keep. No copy of shows |
| `notification` | id; unique (`film_id`, `episode_at`); `created_at`, `read_at` | Kept indefinitely; independent of shows and subscriptions |
| `notification_reason` | (`notification_id`, `kind`, `subject_id`); `added_at`, `details_json` | Historical truth: the person, the rating and confidence, the first known show at that moment |
| `notification_setting` | `kind`; `enabled`, `enabled_at` | Owner intent |
| `notification_pass` | one row; `baseline_at`, `last_success_at` | Baseline marker and pause detection; no other fact records that the step ran |
| `person_subscription` (stage 2) | `person_id`; `subscribed_at` | Owner intent |

No foreign key to `film` or `person`. **Merges** need no hook: the pass and the readers resolve `film_redirect` and `person_redirect` (bounded) and look up episode rows and notifications across the retired ids, so a merge does not reopen an episode or repeat a reason. **Two episode rows** of one surviving Film are combined by the pass, in one batch, into **one effective current episode** on the survivor's row, and the retired rows are deleted. `last_show_start_ms` is the maximum; `episode_at` and `silent` come from the row that held that maximum (on a tie, silent wins, then the earlier time). The other rows' `episode_at` values are kept in `merged_episode_ats` on the survivor's row, together with any values those rows already carried (a chained merge keeps the union). A reason is appended to, and never repeated across, the family's notifications for `episode_at` or any of those values. **Opening the next episode clears `merged_episode_ats`**, so a retired episode never suppresses a later one. Two notifications that already existed for two ids stay as history. A Person split leaves the subscription with the surviving id. **Publications** that replace or delete show rows do not touch any of these tables. If a pruning writer for old generations is ever added, it must keep at least the gap window.

Rows grow with Films ever seen (tens of thousands) and notifications (a few a day at most expected, not measured).

### 8. Rare guest

Designed now, enabled later (owner decision). History starts about 3 November 2026 and film ids on 8 December, too short to call anything rare. An episode row holds only the current episode and the last known show, enough to tell how long the last gap was. It **cannot** derive a share of days with availability or the number of independent episodes and accumulates neither; if the calibration needs them, their source is part of that later design. The reason will fire when a Watchlist Film opens an episode after at least *N* covered days, and may say «впервые за N дней» only when both ends are known. *N*, a minimum history length and any share-of-days criterion are **not chosen here**; they need a short owner-agreed research brief on real data. Until then no code evaluates this kind and no setting shows it.

### 9. API

| Route | Effect |
| --- | --- |
| `GET /api/notifications?cursor=` | The owner's notifications, keyset-paged; unread count; reasons, the current canonical title and **current** availability from the by-film reader, or `unknown`. No write. Response shape and ordering are in the [API reference](../reference/api/notifications.md) |
| `POST /api/notifications/{id}/read` `{read}` | Set or clear `read_at`; idempotent |
| `POST /api/notifications/read-all` `{upTo}` | Read notifications not newer than `upTo`, never a newer one |
| `GET`/`POST /api/notification-settings` | Read or change a type; stage 1 accepts only `anticipated` and `find` |
| `GET`/`POST /api/person-subscriptions` (stage 2) | Read or set the Person bell |

All routes are owner-only behind the existing Access boundary. GET and HEAD stay read-only and join the ADR 0107 audit. No MCP tool, Event, email or push.

## Amendment 1 (2026-12-25, AIR-1143)

**Status:** Accepted, 2026-12-25. **Approval source:** [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2260#issuecomment-8063416254)

Interface appearance is design, not an architectural decision. Removed from this record: section 10 (mockups and layout, including grouping by day), the header icon and bell appearance of section 6, the wording of interface labels, and the response ordering of the feed route. The current design is described in [UI and read models](../architecture/ui-and-read-models.md#notification-center-stage-1-adr-0291-air-1073) and the response in the [API reference](../reference/api/notifications.md). The unit, producer, episodes, reasons, baseline, read-state rules, subscription semantics, persistence and the safety boundary of the routes are unchanged.

## Amendment 2 (2026-12-25, AIR-1150): retention and visibility

**Status:** Accepted, 2026-12-25. **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2273#issuecomment-8065128967)

1. A notification is visible, and counted by every counter and read route, for 14 days after `created_at`, read or unread.
2. An unread notification with an `anticipated` reason stays visible until it is read; after that rule 1 applies.
3. There is no archive view.
4. Rows are not deleted and section 7 is unchanged: the reconciling step relies on stored notifications and reasons to not notify again. The producer, episodes and reasons are unchanged.
5. Visibility is derived at read time; no new state, migration or writer. A reason appended later does not restart the 14 days; only rule 2 can make an older notification visible again.

This narrows what the routes of section 9 return and what the unread count of section 6 counts.

## Amendment 3 (2026-12-25, AIR-1149): no Person reason for a Watchlist Film

**Status:** Accepted, 2026-12-25. **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2273#issuecomment-8065128967)

1. A `person` reason also requires that the Film is not in the Watchlist, as `find` does, in the hourly pass and in the after-subscribe step. A merged Film family counts as one. This narrows owner decisions 2 and 3 below and every "unwatched Films" statement of this record about Persons.
2. An unreadable Watchlist authority skips `person` for that run.
3. `anticipated` is unchanged.
4. It applies to new reasons only: stored notifications and reasons are neither deleted nor hidden.

## Amendment 4 (2026-12-25, AIR-1153): a shorter gap for a subscribed Film

**Status:** Accepted, 2026-12-25. **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2289#issuecomment-8070045184) (selected option: a 3-day pause)

The owner may wait for a better copy of a Film that stays subscribed, so its next showing after a short break must notify.

1. For a Film with an active «Особо жду» subscription (the shared active predicate; a merged family counts as one) a new episode needs at least **3** covered Madrid days with no known show. Every other Film keeps 14. Covered days (section 3) are unchanged. This narrows owner decision 1.
2. The gap lies between two consecutive known shows. For a subscribed Film every show later than `last_show_start_ms` is checked, not only up to the earliest current show: the window can still hold the old show while the next one is already listed. A Film with no episode row and no stored history opens its first episode as before.
3. The length is decided by the subscription at the pass that first sees the later show; the stored episode does not record it. Subscribing after that pass changes nothing for that show. An episode already open or silent when the bell is set is followed by a new one after the next such gap. After unsubscribing, or once the subscription is consumed, 14 applies.
4. The rule is about episodes, so it applies to every kind: `find` stays once per Film ever; `person` may repeat once per new episode. The rebaseline (still silent) and the after-subscribe `person` step use the same length, whether or not the `anticipated` type is enabled.
5. If the subscriptions cannot be read, a Film whose answer depends on them (a gap of 3 or more and under 14 covered days) is neither written nor given reasons in that pass; a later pass decides it.
6. No migration and no backfill. A later show already recorded in `last_show_start_ms` is not examined again. A subscribed Film outside the window at deploy that returns after 3 or more covered days notifies.

The limit of section 3 stands: a gap whose days no replayed publication covers does not count, and a short gap has less margin for a missed publication than a long one.

## Alternatives considered

| Choice | Alternative | Why not proposed |
| --- | --- | --- |
| Reconciling step | Hooks in each writer (publish, Discovery, binder, credits, predictions, bell, merges) | Many points to miss; each needs its own retry; couples domains |
| Reconciling step | Signal rows and a consumer, or a Workflow | New control state for a pass that can simply recompute |
| Hourly tick | `1-59/2` or `11-59/15` | Faster delivery that nobody asked for, at many times the reads; revisit if an hour is too slow |
| One per episode | One per reason | Duplicates the same Film |
| Stored feed | Compute the feed on GET | Read state, history and "when it became true" cannot be derived |
| Episode row per Film | Compute episodes from all show history | Unbounded reads and an unpromised retention |
| Episode row per Film | Copy shows or reuse Events | A second availability authority or technical history |

## Consequences

One pass an hour reads the whole programme window and resolves its identities: up to an hour of delay, and a D1 read and subrequest cost inside the hourly invocation that is **not measured**. The implementation card measures it before activation; if the window reader answers `unavailable` (row cap or budget) the pass writes nothing and logs a typed outcome; 48 hours of that ends in a silent rebaseline. No existing reader, writer or table is replaced, so nothing is retired.

## Failure, idempotency and recovery

- Source fault, withheld or failed run: the pin does not move; no new episode and no covered day.
- Pinned but not replayed: present shows still count; the day is not covered.
- Partial pass or crash: each Film's episode and notification are written in one batch; the next pass completes the rest.
- Overlapping passes: unique keys and a compare-and-set on the episode row.
- Rollback: turn the flag off, or revert the code. Tables are additive and stay; a code revert does not undo data.

## Test matrix

Stage 1 runs every row without its Person cases, and checks that no Person kind, route or control exists. Stage 2 adds them, plus: absent table is inert, and enabling with no subscription emits nothing.

| Area | Cases |
| --- | --- |
| Episode | future show first; last show 1 January and a 9 January publication listing 16 January opens one; 13 and 14 covered days; failed, withheld, unreplayed and pre-0091 generations; repeat sync; stored show inside the gap; late binding; stale attachment; subscription between publication and tick; merged rows; DST day boundary |
| Baseline | first pass emits nothing on a `partial` window; `unavailable` writes nothing; settings POST before the first tick does not mark the baseline done; late prediction and late attachment in the baseline generation; the accepted leak; disable and re-enable |
| Person subscribe (stage 2) | notifies for Films already listed, including silent rows; watched excluded; appends to an existing read notification without unread; POST run fails and the tick completes; double POST; unsubscribe and subscribe again repeats nothing; late credit; POST step leaves `notification_pass` unchanged, before the baseline and after a 48-hour pause; merged rows |
| Merged family | A merged into B: no repeat for either id's current episode; B's next episode notifies again |
| Pause | pass older than 48 h rebaselines silently after flag off and on, outage and unavailable reader; 47 h does not |
| Reasons | several in one pass; appended later; 4.5 medium, 4.0 high, 4.0 medium; late prediction; late credit; actor and director; find once ever; rare never fires |
| Personal | historically watched with bell (rewatch) notifies; new viewing stops; re-subscribe race; unknown watched state; authority unavailable |
| Identity | Film merge and Person merge or split before and after a notification |
| Feed | read, unread, mark all with a newer arrival, pagination, cross-device, current availability unknown, GET write audit |

## Implementation plan and rollout (atomic; no cards are created by this record)

**Stage 1**

1. Migration and schema contract for the five tables (number assigned by the owner; apply is a separate operation).
2. Episode and reason engine for `anticipated` and `find`, offline and inert behind the flag, including the silent rebaseline after a pause, with the episode, reason and pause tests.
3. Cost measurement of one pass on a safe copy and a read-only estimate of expected volume.
4. Feed, read and settings routes, GET audit, API reference.
5. Inbox, history page and settings UI.
6. Activation: owner-approved `NOTIFICATIONS` flag, baseline pass, readback; then flag removal.

**Stage 2 (new functionality)**

7. Additive migration for `person_subscription`, numbered and applied separately. While the table is absent the Person routes answer unavailable, no bell is shown and the pass skips the kind; a deploy activates nothing while the table is absent. A code deploy **after** the stage 2 migration is applied exposes the Person bell; that is harmless without subscriptions.
8. Person subscription routes, the `person` reason and the POST step, with the Person tests.
9. Person bell and the settings entry.

Stage 2 cannot flood when enabled: the table starts empty, so no `person` reason can exist until the owner subscribes, and then only for that Person's unwatched Films in the programme. It needs no rebaseline. Rollback is a code revert; rows stay.

**Later:** rare-guest research brief, then its own change.

## Owner decisions

Product Owner, 24 December 2026:

1. A new episode after 14 days without a known show in successfully published programmes.
2. A Person notification is about the Film being in the programme, and subscribing to a Person notifies at once about their Films already there. The Film bell stays silent for shows already listed.
3. Favourite Persons: unwatched Films only.
4. A reason appended to a read notification leaves it read and stays distinguishable as added later.
5. The available types are on by default.
6. Exceptional find: rating ≥ 4.5, or 4.0 with high confidence.
7. Rare guest: designed now, enabled later.
8. Notifications for already built components come first; Person subscriptions are new functionality and follow in stage 2.
9. ADR accepted ([approval](https://github.com/vladimino/iptv-watchlist/pull/2106#issuecomment-8028313110)).

## Evidence

- **Original decision:** [Product Owner acceptance, 24 December 2026](https://github.com/vladimino/iptv-watchlist/pull/2106#issuecomment-8028313110).
- **Implementation:** none.
- **Dated verification:** read-only measurement of 24 December 2026, as reported by the Coordinator: 7,431 Films in the current run, 734 with a prediction, 634 eligible (unwatched, not in the Watchlist); 0 eligible at ≥ 4.5, 4 at 4.0 high, 27 at 4.0 medium; 13 Films at ≥ 4.5 in the whole store.
- **Uncertainty:** notification volume, pass cost, and the adequacy of 14 days are not measured.

## Follow-ups

Rare-guest calibration; «Сначала редкие» sorting is outside this scope.

## Amendment 2026-12-26: the type settings move to «Настройки»

**Status:** Accepted
**Decision date:** 2026-12-26 (option: «Да, перенести»: the notification switches move to «Настройки» and notifications keeps a link)
**Approval source:** [Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2344#issuecomment-8090195039)

- The type switches (`anticipated`, `find`, `person`) are on `/admin/settings`. The history page and the header list keep a link there and no longer read or write the settings. This replaces the settings surface of section 9 and of delivery steps 5 and 9.
- `GET` and `POST /api/notification-settings` and the stored settings are unchanged, including their authorization: the Worker-wide Cloudflare Access application and the same-origin `Origin` of a `POST`, with no owner check of its own.
- `/admin/settings` shows other values read-only through `GET /api/admin/settings/values`, which the Worker verifies as the owner's (Access token, audience and owner e-mail). A secret or an address answers only whether it is set.

## Amendment 5 (2026-12-26): the thresholds, the reminder days and the programme address are the owner's settings

**Status:** Accepted
**Decision date:** 2026-12-26. Selected option: a new settings table (migration number 0114 assigned) that holds these values and later ones without a further migration. The owner's answer: «новая таблица и параметров будет больше, сразу предусмотри». The Letterboxd username stays read-only.
**Approval source:** [Executor record of the Product Owner decision, as relayed by the coordinator](https://github.com/vladimino/iptv-watchlist/pull/2384#issuecomment-8101378604)

- Table `owner_setting` (migration 0114, [schema](../reference/data/d1-schema.md#owner-settings-migration-0114)) holds one row per setting: a registered key, a JSON value, a revision. Triggers keep every revision in `owner_setting_history`; no row is deleted. A later setting is a new entry of the code registry, not a migration.
- The four numbers of sections 3 and 4 and of amendment 4 (find at 4.5, or 4.0 with high confidence; 14 covered days, 3 with an active subscription) become **defaults**. The owner's stored value wins. The high-confidence threshold never exceeds the ordinary one, and the subscribed gap never exceeds the ordinary gap.
- The ordinary gap (`reminder.gap_days`) is at least 14 days for now: below it a gap can lie between two shows of one window, and the pass would have to read every later show of every Film, too heavy a read for D1 today. The subscribed gap has no such floor (amendment 4 already reads every later show of a subscribed Film).
- The EPG feed address saved by the owner wins over the Worker variable `EPG_XML_URL`. It is never answered back to a reader.
- No table, no row or a `NULL` value: the default. A read that **fails** is not a default: the notification pass and the programme load fail and retry at their next natural run.
- A change applies from the next pass or load. Stored episodes, reasons and notifications are not recomputed or withdrawn; `find` stays once per Film ever. Lowering a find threshold can therefore notify several Films already in the programme.
- The page asks for no confirmation: it names the consequence beside «Сохранить» and offers to take a save back (owner-approved mockup, 26 December 2026). The decision above is unchanged.
- The one writer is the owner-verified `POST /api/admin/settings/values` (compare-and-swap on the revision). The migration's assignment authorizes no production apply.

## Amendment 6 (2026-12-28, AIR-1251): a read notification is shown for 24 hours

**Status:** Accepted, 2026-12-28. **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2495#issuecomment-8160682411)

1. A read notification is visible, and counted by every counter and read route, for 24 hours after `read_at`. This replaces "read or unread" in rule 1 of amendment 2 and "after that rule 1 applies" in its rule 2.
2. Unread retention is unchanged: 14 days after `created_at`, and an unread notification with an `anticipated` reason until it is read. A notification marked unread again follows these rules.
3. A notification that was no longer visible when it was marked read does not become visible again.
4. Rows are not deleted, and no operation to clear notifications is added. Visibility is still derived at read time; no new state, migration or writer.

## Amendment 7 (2026-12-30): rare guest

**Status:** Accepted, 2026-12-30; not implemented. **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2517#issuecomment-8203794056)

[ADR 0322](0322-airing-rarity-is-a-derived-per-film-projection.md#7-notifications-amends-adr-0291-sections-4-and-8) sets the data source and rule of section 8 and replaces the `rare` row of section 4: a `rare` reason for Watchlist Films (rewatch included) and a `rare_find` reason for unwatched Films outside the Watchlist that pass the `find` thresholds. `find` itself is unchanged.

## Amendment 8 (2026-12-30, AIR-1153): the short gap is an absence from the programme

**Status:** Accepted, 2026-12-30. **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2601#issuecomment-8229229807)

Amendment 4 measured the short gap between two consecutive show dates. A daily publication that added a show far ahead of the last known one then opened a new episode although the Film had never left the programme, and the owner was notified again on consecutive days.

1. For a subscribed Film the short rule requires an absence: the last known show is at least the configured number of covered Madrid days (3) before the reappearance, which is the publication that lists the Film again, or the new show if that is earlier. While the last known show is ahead, no episode opens under this rule.
2. It replaces points 2 and, for the short length, 5 of amendment 4. The long rule of section 3 is unchanged and applies to a subscribed Film too.
3. No migration and no cleanup: episodes and notifications already written stay.

## Amendment 9 (2026-12-30, AIR-1153): `person` is once per Film

- **Status:** Accepted
- **Date:** 2026-12-30
- **Approval source:** [Product Owner decision, recorded on the delivery PR](https://github.com/vladimino/iptv-watchlist/pull/2605#issuecomment-8230206696)

1. A Film gets a `person` reason only in one episode of its life. A notification of an earlier episode with any Person, under the Film or a merged id, stops `person` for later episodes, also after a subscription to another Person of the Film.
2. Inside that one episode each matching Person is still listed once.
3. This replaces the sentence of amendment 4 point 4 that `person` may repeat once per new episode. Other reasons are unchanged. No migration and no cleanup: stored reasons count, so what the owner already processed does not return.
