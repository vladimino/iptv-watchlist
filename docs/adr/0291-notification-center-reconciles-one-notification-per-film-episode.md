# ADR 0291: Notification Center records one notification per Film availability episode, produced by one reconciling step on the hourly tick

**Status:** Proposed  
**Original decision date:** none (not accepted)  
**Recorded at:** 2026-12-24  
**Approval source:** pending Product Owner decision on this ADR  
**Related work:** [AIR-1012](https://trello.com/c/FnrrjF0f); [ADR 0285](0285-anticipated-films-are-a-separate-owner-preference.md) («Особо жду»), [ADR 0114](0114-film-availability-lifecycle.md), [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md), [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md), [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md), [ADR 0107](0107-get-head-read-side-effect-boundary.md)  
**Supersedes:** None  
**Superseded by:** None

## Context

The owner wants a personal feed of viewing opportunities, separate from Events and the Monitor, for four scenarios: «Особо жду», favourite persons, rare guest and exceptional find. A fact that makes a Film notable can arrive at different times: an EPG publication, a later Discovery assignment or identity binding, a later credit, a later prediction, or an owner click.

Facts verified on `main` while writing:

- A published run moves `published_epg_authority.programme_run_id` only for phase `published` (`commitPublish`, `src/published-epg.js`); a withheld run does not. Discovery rows arrive after publication, and the write-once mark `published_epg_generation.discovery_replayed_at` records that the pinned run completed its replay lap (`markRunReplayed`, `src/discovery-authority.js`).
- Show rows carry a nullable `canonical_film_id`, attached only since the ADR 0248 E3 activation on 8 December 2026; rows are never re-pointed on a Film merge, and a stale attachment must be excluded at read. `readAvailabilityWindow` (`src/availability-reader.js`) already applies these rules.
- The publish commit deletes show rows only when it replaces the programme of the same run. No writer prunes earlier generations today, and no contract promises that they stay.
- «Особо жду» has one shared active predicate, `ACTIVE_ANTICIPATION_SQL` (`src/film-anticipation.js`); consumption is derived at read time.
- `film_person_credit_record.observed_at` is source evidence time and is not a reliable "new credit" marker.
- `mergeFilms` (`src/canonical-mutations.js`) deletes the retired Film row, so a foreign key to `film` from new tables would need a merge hook.

## Decision

### 1. Unit: one notification per (Film, availability episode)

A notification belongs to one Film and one episode. Reasons are rows under it and are appended as they become true. No notification per show, channel, person or sync.

### 2. Producer: one level-triggered reconciling step

`reconcileNotifications` runs as an independent promise with its own catch on the existing hourly cron (`0 * * * *`). It adds no cron, Scheduled Task, queue, EPG producer or hook in any writer. Each pass reads the current facts and inserts what is missing; unique keys make repeats, retries, restarts and overlapping passes harmless. A missed pass is repaired by the next one.

Input is the ADR 0248 window reader (validated shows by surviving `film.id`), over every known show of the publication from `now − 72 h` to the stored future (7 days, the «Программа» horizon), including the ADR 0267 carried rows. A future show is enough.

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

A new episode opens for a Film with a known show when **both** hold:

1. no accepted attached show of the Film (or of a Film merged into it) is stored between its last known show and the earliest current one (indexed probe on `published_epg_show_by_film`, so an outage of the reconciler does not create a gap); and
2. at least **14 covered Madrid days** lie between them (owner decision). A day is covered when it has a generation with phase `published` and a non-null `discovery_replayed_at`. Failed, withheld and not yet replayed runs do not count.

A Film with no episode row is checked the same way against stored history. With no earlier attached show it opens its first episode; history before 8 December 2026 is unknown, so "first" means first known.

The result is never a statement that the Film was absent. A show that is unattached or stale is unknown; a long-unattached Film that becomes attached can therefore look new. A cancelled future show still counts as known, which errs towards silence.

```mermaid
stateDiagram-v2
  [*] --> Silent: baseline or continuation
  [*] --> Open: first known show
  Silent --> Open: 14 covered days with no known show
  Open --> Open: repeat, sync, new generation, late binding
  Open --> Open: 14 covered days with no known show, next episode
```

`Silent` is a row with `opened_at` null: it never produces a notification.

### 4. Reasons

A reason is added to the current episode only while the Film has a known show, and only if `episode.opened_at` is later than the time that reason type was enabled.

| Kind | True when | Extra rule |
| --- | --- | --- |
| `anticipated` | the Film is in `ACTIVE_ANTICIPATION_SQL` | `opened_at` later than `subscribed_at` |
| `person` | a subscribed Person has an `actor` or `director` credit on the Film | `opened_at` later than the Person subscription; no positive watched evidence |
| `find` | prediction rating ≥ 4.5, **or** ≥ 4.0 with confidence `high` (owner decision); no positive watched evidence; not in the Watchlist | at most once per Film, ever |
| `rare` | Film is in the current Watchlist and the episode follows a long gap | designed, **not enabled**; see section 8 |

- **Watched evidence** is any viewing, rating or watched fact in the Personal authority. Absence of a fact is not proof; such a Film counts as unwatched.
- **Predictions** are read through the Predictions authority-routed reader; this record neither chooses an authority nor calls a model.
- **Watchlist** is read through the ADR 0186 authority.
- If one authority cannot be read, its reason kinds are skipped in that pass and added by a later one. Nothing is inferred from an unavailable read.
- **Consumption and unsubscribe.** A new viewing or a removed subscription stops new reasons at the next pass. Existing notifications and reasons stay. A new subscription has a new epoch and never notifies about an already open episode.
- **Disable and re-enable** a type: no reasons while disabled; re-enabling moves its enabled time to now, so nothing is backfilled.

### 5. First launch

The first pass records every Film with a known show as `Silent` and only then writes the four setting rows with their enabled time. No notification can exist before that. The measured 4 eligible "4.0 high" Films of 24 December are therefore not announced. A Film that was already in the programme at launch gets no notification from a later prediction or credit until a new episode.

Delivery is inert: a temporary Worker flag `NOTIFICATIONS` (default off, registered with its removal card) gates the step and the UI, after the schema apply. Turning it on again after a long pause is a rebaseline decision in the runbook, not an automatic burst.

### 6. Read state

Read state is per notification, stored in D1, shared by all devices. Only an explicit action changes it: mark read, mark unread, mark all read (bounded by the newest notification the client has seen). Opening the dropdown or a Film changes nothing. **Proposed:** a reason appended to a read notification leaves it read and is shown as added later (open question 1).

The badge counts unread notifications, not Films, shows or reasons.

### 7. Persistence

Additive tables; no migration number is assigned by this record. Names are indicative.

| Table | Key and content | Why it cannot be computed |
| --- | --- | --- |
| `film_show_episode` | `film_id`; `opened_at` (nullable), `last_show_start_ms` | Stable episode identity, the launch baseline and late reasons. Recomputing it needs an unbounded history that nothing promises to keep. Two times per Film, no copy of shows |
| `notification` | id; unique (`film_id`, `episode_opened_at`); `created_at`, `read_at` | Kept indefinitely; independent of shows and subscriptions |
| `notification_reason` | (`notification_id`, `kind`, `subject_id`); `added_at`, `details_json` | Historical truth: the person, the rating and confidence, the first known show at that moment |
| `person_subscription` | `person_id`; `subscribed_at` | Owner intent |
| `notification_setting` | `kind`; `enabled`, `enabled_at` | Owner intent; also the baseline marker |

No foreign key to `film` or `person`. **Merges** need no hook: the pass and the readers resolve `film_redirect` and `person_redirect` (bounded) and look up episode rows and notifications across the retired ids, so a merge does not reopen an episode or repeat a reason. Two notifications that already existed for two ids stay as history. A Person split leaves the subscription with the surviving id. **Publications** that replace or delete show rows do not touch any of these tables. If a pruning writer for old generations is ever added, it must keep at least the gap window.

Rows grow with Films ever seen (tens of thousands) and notifications (a few a day at most expected, not measured).

### 8. Rare guest

Designed now, enabled later (owner decision). History starts about 3 November 2026 and film ids on 8 December, too short to call anything rare. The episode rows accumulate what is needed: the time of the previous known show and the covered days since. The reason will fire when a Watchlist Film opens an episode after at least *N* covered days, and may say «впервые за N дней» only when both ends are known. *N*, a minimum history length and any share-of-days criterion are **not chosen here**; they need a short owner-agreed research brief on real data. Until then no code evaluates this kind and the settings show it as unavailable.

### 9. API

| Route | Effect |
| --- | --- |
| `GET /api/notifications?cursor=` | Newest first, keyset (`created_at`, id); unread count; each item has its reasons, the current canonical title and **current** availability from the by-film reader, or `unknown`. No write |
| `POST /api/notifications/{id}/read` `{read}` | Set or clear `read_at`; idempotent |
| `POST /api/notifications/read-all` `{upTo}` | Read every notification not newer than `upTo` |
| `GET`/`POST /api/notification-settings` | Read or change a type |
| `GET`/`POST /api/person-subscriptions` | Read or set the Person bell |

All routes are owner-only behind the existing Access boundary. GET and HEAD stay read-only and join the ADR 0107 audit. No MCP tool, Event, email or push.

### 10. UI mockups

Desktop header, the bell to the right of the navigation:

```text
▶ в эфире   Главная  Программа  Фильмы  Люди  События        [Свежесть]  [🔔 ②]
                                                        ┌──────────────────────────────┐
                                                        │ Уведомления     Все прочитать│
                                                        │ ● Дюна: часть третья         │
                                                        │   Особо жду · Вильнёв        │
                                                        │   Скоро · 2 ч назад      [✓] │
                                                        │ ○ Название фильма            │
                                                        │   Находка: прогноз 4.5       │
                                                        │   Сейчас нет известных показов│
                                                        │ Вся история →    Настройки → │
                                                        └──────────────────────────────┘
```

History page `/notifications`:

```text
Уведомления                         [Все прочитать]  [Настройки]
24 декабря
 ● [постер]  Дюна: часть третья                      [Прочитано]
             Особо жду
             Режиссёр: Дени Вильнёв · добавлено позже
             Доступно сейчас
23 декабря
 ○ [постер]  Название фильма                       [Непрочитано]
             Прогноз 4.0, уверенность высокая
             Сейчас нет известных показов
                         [Показать ещё]
```

Person page and «Люди» list:

```text
Дени Вильнёв            [🔔]   ← «Сообщать о фильмах в программе»
Режиссёр · 9 фильмов
```

Settings (a section of the history page):

```text
[✓] Особо жду
[✓] Любимые персоны
[✓] Исключительная находка
[ ] Редкий гость — появится, когда накопится история
```

Mobile: the bell and badge stay in the header; a tap opens the list as a full-width sheet, one column, the same actions.

```text
┌───────────────────────┐   ┌───────────────────────┐
│ ▶ в эфире      [🔔 ②] │   │ Уведомления        ✕  │
│ Главная Программа …   │   │ ● Дюна: часть третья  │
│                       │   │   Особо жду · Скоро   │
│                       │   │              [✓]      │
│                       │   │ Вся история →         │
└───────────────────────┘   └───────────────────────┘
```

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

One pass an hour reads the whole programme window and resolves its identities: up to an hour of delay, and a D1 read and subrequest cost inside the hourly invocation that is **not measured**. The implementation card measures it before activation; if the window reader answers `unavailable` (row cap or budget) the pass writes nothing and logs a typed outcome. No existing reader, writer or table is replaced, so nothing is retired.

## Failure, idempotency and recovery

- Source fault, withheld or failed run: the pin does not move; no new episode and no covered day.
- Pinned but not replayed: present shows still count; the day is not covered.
- Partial pass or crash: each Film's episode and notification are written in one batch; the next pass completes the rest.
- Overlapping passes: unique keys and a compare-and-set on the episode row.
- Rollback: turn the flag off, or revert the code. Tables are additive and stay; a code revert does not undo data.

## Test matrix

| Area | Cases |
| --- | --- |
| Episode | future show first; repeat sync; new generation; 13 and 14 covered days; failed, withheld, unreplayed days; reconciler outage with stored shows; late binding; stale attachment; DST day boundary |
| Baseline | first pass emits nothing; late prediction on a baseline Film; disable and re-enable |
| Reasons | several in one pass; appended later; 4.5 medium, 4.0 high, 4.0 medium; late prediction; late credit; actor and director; find once ever; rare never fires |
| Personal | historically watched with bell (rewatch) notifies; new viewing stops; re-subscribe race; unknown watched state; authority unavailable |
| Identity | Film merge and Person merge or split before and after a notification |
| Feed | read, unread, mark all with a newer arrival, pagination, cross-device, current availability unknown, GET write audit, mobile and desktop |

## Implementation plan (atomic; no cards are created by this record)

1. Migration and schema contract for the five tables (number assigned by the owner; apply is a separate operation).
2. Episode and reason engine, offline and inert behind the flag, with the episode and reason tests.
3. Cost measurement of one pass on a safe copy and a read-only estimate of expected volume.
4. Read and mutation routes, GET audit, API reference.
5. Inbox, history page and settings UI.
6. Person bell.
7. Activation: owner-approved flag, baseline pass, readback; then flag removal.
8. Later: rare-guest research brief, then its own change.

## Open owner questions

1. A new reason on an already read notification: (A, proposed) stays read, marked «добавлено позже»; (B) becomes unread again.
2. Subscribing (bell or Person) while the Film is already in the programme: (A, proposed) nothing until a new episode; (B) Persons only: notify about films already in the programme; (C) both notify at once.
3. Favourite Person and watched Films: (A, proposed) unwatched only; (B) also rewatches, always; (C) a per-type switch.
4. Defaults: (A, proposed) the three available types are on; (B) all off until enabled.

## Evidence

- **Original decision:** pending. Owner inputs of 24 December 2026 used here: 14 days without a known show in successfully published programmes; Person notification when the Film is in the programme; rare guest designed and enabled later; find threshold 4.5, or 4.0 with high confidence.
- **Implementation:** none.
- **Dated verification:** read-only measurement of 24 December 2026, as reported by the Coordinator: 7,431 Films in the current run, 734 with a prediction, 634 eligible (unwatched, not in the Watchlist); 0 eligible at ≥ 4.5, 4 at 4.0 high, 27 at 4.0 medium; 13 Films at ≥ 4.5 in the whole store.
- **Uncertainty:** notification volume, pass cost, and the adequacy of 14 days are not measured.

## Follow-ups

Rare-guest calibration; «Сначала редкие» sorting is outside this scope.
