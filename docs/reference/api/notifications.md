# Notification Center (`notifications/2`)

The owner's feed of viewing opportunities, separate from Events and the Monitor ([ADR 0291](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md) section 9, AIR-1072). Notifications are written by the hourly [reconciling step](../../architecture/persistence-and-migration.md#notification-center-state-adr-0291-stage-1); these routes read them and change only the read state, the type settings and (stage 2) the Person subscriptions. The `rare` and `rare_find` types exist only after the [activation](#rare-reasons-adr-0322) of the rarity projection. There is no MCP tool, Event, email or push. The UI is described in [UI and read models](../../architecture/ui-and-read-models.md#notification-center-stage-1-adr-0291-air-1073).

**Access.** The routes sit behind the Worker's owner-only Access application. All answers are `Cache-Control: no-store`. There is no feature flag: the temporary `NOTIFICATIONS` flag is [retired](../feature-flags.md) (AIR-1142).

## Lifetime (AIR-1150, AIR-1251)

[ADR 0291](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md#amendment-6-2026-12-28-air-1251-a-read-notification-is-shown-for-24-hours) amendments 2 and 6.

- **Unread:** shown and counted for **14 days** (14 × 24 hours) after `created_at`; at exactly 14 days it is gone. An unread notification with an `anticipated` reason stays until it is read.
- **Read:** shown and counted for **24 hours** after `readAt`, whatever its age; at exactly 24 hours it is gone. A row that had already expired when it was marked (a "mark all" covers hidden rows too) stays hidden.
- **Unread again:** the unread rule applies to `created_at`, so an older row without an `anticipated` reason leaves at once.

The rule covers the groups, the group pages, the header list and `unread`, `total` and every `count`. There is no archive view and no "clear" operation.

It is derived at read time from `created_at`, `read_at` and the reasons: no column, migration or writer, and **no row is ever deleted** — the reconciling step looks its earlier notifications up to not notify again, and is unaffected. A reason appended later does not restart either period.

The unread view, `unread` and the header list read the partial index `notification_unread`. A group page of `find` or a Person walks only the last 15 days of `notification_feed` (read at most 24 hours ago, then at most 14 days old). A read «Особо жду» row can be of any age and no index holds `read_at`, so `total`, the all view's group list and its `anticipated` page read the history.

## Groups (AIR-1143)



The feed is grouped by reason. It replaced the flat `notifications/1` page; `public/notifications.js` is its only client. A notification is in **exactly one** group, decided by priority: `anticipated`, then `person`, then `find`, then `rare_find`, then `rare`; between two Persons the earlier reason wins, then the smaller stored id. A stored Person or Film id that was merged since answers as its survivor. So the group counts of a view add up to its total. Nothing about groups is stored.

`GET /api/notifications` (and `HEAD`) lists groups, the one with the newest notification first, 10 per page, each with its first 3 rows:

```json
{"contract":"notifications/2","unread":3,"total":40,"latestId":42,"nextGroups":null,"groups":[
 {"key":"person:…","kind":"person","person":{"id":"person:…","name":"…"},"count":12,"unread":3,"latestAt":"…","next":"2026-12-24T09:00:00.000Z_23","items":[
  {"id":42,"filmId":"<film.id>","createdAt":"…","readAt":null,
   "film":{"title":"…","titleState":"resolved","originalTitle":"…","year":2024,"poster":null},
   "also":[{"kind":"find"}],"find":{"predictedRating":4.5,"confidence":"medium"},"addedLater":false,
   "showing":{"state":"recording","startMs":0,"channel":"…"}}]}]}
```

| Query | Meaning |
| --- | --- |
| `unread=1` | Only unread notifications (AIR-1141) among the shown ones: the same groups, `count` and order computed over them |
| `type=person\|anticipated\|find` | Only notifications that hold a reason of that type ([type filter](#type-filter-air-1251)). Combines with `unread`, `upTo`, `group` and `cursor`; not with `brief` |
| `cursor=` | The next page of groups (`nextGroups`) |
| `upTo=<id>` | Leaves out notifications newer than `id`, from the rows and the group counts. The page sends its view's `latestId` with every later page, so what it counts is what its "mark read" marks. `unread`, `total` and `latestId` do not change with it. Not combined with `brief` |
| `group=<key>&cursor=` | One group, 20 rows per page after the item cursor (`next`): `{contract, group, unread, total, latestId, items, next}`. Keys: `anticipated`, `find`, `person:…` |
| `brief=1` | The header list: 5 groups of 2 rows, titles only (`id`, `filmId`, `createdAt`, `readAt`, `film`), no availability read. Not combined with `group` or `cursor` |

A malformed cursor, group, type or `upTo`, or another value of `unread` or `brief`, is `400`.

| Field | Meaning |
| --- | --- |
| `unread`, `total` | Unread and all shown notifications (not Films, shows or reasons), by the [lifetime](#lifetime-air-1150-air-1251) rule; never narrowed by `type` |
| `types` | `{person,anticipated,find}`, each `{total,unread}`: the shown notifications holding a reason of that type. A notification with several types counts in each, so the three can add up to more than `total` |
| `latestId` | The newest stored notification id (shown or not), `null` when there is none; the `upTo` of the "mark read" requests |
| `kind`, `person` | `anticipated`, `find` or `person`; a `person` group has the surviving id and current name (the name recorded with the reason only when the current record has none). No gender or role |
| `count`, `unread` of a group | Notifications of the group in this view, and the unread ones |
| `also` | The other reasons of the notification: `{kind}` or `{kind:"person",person}` |
| `find` | The predicted rating and confidence recorded with the `find` reason, else `null` |
| `addedLater` | Some reason was appended after the notification was created (ADR 0291 decision 4) |
| `film` | Current canonical display title. `titleState` is `resolved`, `title_missing` (with `titleFallback`, the original title), `title_conflict` or `unavailable` |
| `showing` | **Current** availability from the by-film reader ([ADR 0114](../../adr/0114-film-availability-lifecycle.md)): `recording` (the ready show that stays longest), `soon` (on air or within 24 hours; the show whose recording appears first), `later` (the next known show, further than 24 hours), `none`, or `unknown`; with `startMs` and `channel` for the first three. An incomplete read never says `none`. The reader is asked 10 Films at a time, so its caps (50 shows per Film, 500 per request) are not exhausted by the page itself |

**Cost.** Every request is a fixed number of statements. Nothing about groups or the lifetime is stored. `total` with `types` (one statement, on every feed answer, the header list's too) and the all view's group list scan the `notification` table, which grows because no row is deleted; see [lifetime](#lifetime-air-1150-air-1251). Offline on in-memory SQLite with 10,000 notifications, 100 of them unread and the rest read long ago, the total took about 0.5 ms and the group list about 2 ms. These are not D1 production measurements. An index on `read_at` (a migration) would bound both reads if the history ever makes it necessary.

## Type filter (AIR-1251)

A notification matches **every** type it holds a reason of. Under `type` it is grouped by that type, not by the usual priority: `anticipated` and `find` give their one group, `person` gives a group per Person (the earliest `person` reason, then the smaller stored id). `count`, the group pages and `also` follow the filtered group, so the counts of a filtered view still add up to `types[type]`. An unread «Особо жду» notification older than the lifetime is also listed under its other types.

## Read state

Per notification, shared by all devices. Only these two requests change it.

- `POST /api/notifications/{id}/read` with `{"read":true|false}`: idempotent; a read notification keeps its first `readAt`. Works on any stored row, shown or not. Answers `{"id","readAt","visible","unread"}`; `visible` is `false` when the row is past its [lifetime](#lifetime-air-1150-air-1251) after the change, and the page then drops it. An unknown id is `404`, `notification_not_found`.
- `POST /api/notifications/read-all` with `{"upTo":<notification id>}` and optionally `"group":<key>` and `"type":<type>`: marks every unread notification (of that type, and of that group as it is decided under that type at write time) with an id not greater than `upTo`, so one that arrived after the view was read stays unread. It may also mark expired unread rows, which are shown nowhere. Answers `{"unread"}` (shown ones). It cannot be undone by one request; the UI asks first.

## Settings

`GET /api/notification-settings` answers `{"contract":"notification-settings/1","settings":[{"kind":"anticipated","enabled":true},{"kind":"find","enabled":true}]}`. A type with no stored row is enabled. Once the table of migration 0105 exists the list ends with a third type, `person`, and the POST accepts it; before that it is neither listed nor accepted. Disabling `person` stops new `person` reasons; re-enabling it adds the reasons for the subscribed Persons' unwatched, not watchlisted Films then in the programme (unlike the other types, this backfills).

The switches are on `/admin/settings` ([AIR-1188](https://trello.com/c/SZtYeaWK)); the history page links there. Both methods are protected by the owner-only Access application and, for `POST`, the same-origin `Origin`; the Worker holds no owner check of its own on this route.

`POST /api/notification-settings` with `{"kind":"anticipated"|"find"|"person","enabled":true|false}` answers the same document. Re-enabling a disabled type moves its `enabled_at` to now, so nothing is backfilled; repeating "on" changes nothing. These routes never write the pass row, so they cannot complete the baseline.

## Person subscriptions (`person-subscriptions/1`, stage 2)

An `anticipated` notification needs an availability episode that opened after the bell was set. For a subscribed Film a new episode also opens when it returns after 3 covered days out of the programme (its last known show that long past); while a show is still ahead, further listings do not notify again. Every other Film needs 14 covered days ([ADR 0291 amendment 8](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md#amendment-8-2026-12-30-air-1153-the-short-gap-is-an-absence-from-the-programme), AIR-1153).

The `person` reason is added only for a Film that is unwatched and, like `find`, not in the Watchlist (AIR-1149; a merged Film family counts as one). An unreadable Personal or Watchlist authority skips the kind for that run. Reasons stored earlier stay.

The storage side of the Person bell (AIR-1135); the [UI](../../architecture/ui-and-read-models.md#stage-2-the-person-bell-air-1136-adr-0291-step-9) is AIR-1136. With the table of migration 0105 absent both methods answer `503`, `person_subscriptions_unavailable`.

- `GET /api/person-subscriptions` (and `HEAD`): `{"contract":"person-subscriptions/1","subscriptions":[{"personId":"person:…","subscribedAt":"…"}]}`, oldest first. `personId` is the surviving Person: a stored id that was merged since is resolved through `person_redirect`.
- `POST /api/person-subscriptions` with `{"personId":"person:…","subscribed":true|false}`: idempotent set-state; answers `{"personId","subscribed","subscribedAt"}` with the surviving id. A repeated "on" keeps `subscribedAt`; "off" by any id of the Person removes the subscription. "On" for an id that holds no `person_record` is `404`, `person_not_found`.

After an "on" the Worker answers first and then runs the reconciling step for that Person (`reconcilePersonNotifications`, `ctx.waitUntil`), best effort: the unwatched Films already in the programme and not in the Watchlist get their notification without waiting for the tick. The step never writes `notification_pass`; before the baseline, or when the last full pass is older than 48 hours, it does nothing. The hourly pass is its retry. It logs one `notification_person_step` line without ids or titles.

## Refusals

| Check | Refusal |
| --- | --- |
| Method | `405` |
| POST: `Origin` equals the Worker's origin | `403` |
| POST: `Content-Type` is `application/json` | `415` |
| POST: exactly the listed keys and types, at most 512 characters (Person subscriptions: 1024) | `400` (`invalid_request` for the shape) |
| The store is readable | `503`, `notifications_unavailable`; never an empty feed |

GET and HEAD issue only `SELECT` statements ([read side effects](read-side-effects.md)).

## Rare reasons ([ADR 0322](../../adr/0322-airing-rarity-is-a-derived-per-film-projection.md#7-notifications-amends-adr-0291-sections-4-and-8), AIR-1275)

**Gate.** While `film_airing_rarity_state.activated_at` is absent or NULL (also while the tables are absent) nothing below exists: the settings and `types` do not list the two kinds, `type`, `group` and the read-all body refuse them with `400`, and the reconciling step writes no rare reason. Only the owner-run [activation](../../runbooks/airing-rarity-activation.md) sets it.

| Kind | Film | Also required |
| --- | --- | --- |
| `rare` | in the Watchlist, watched ones included | the rare rule |
| `rare_find` | not in the Watchlist, unwatched | the exceptional-find thresholds and the rare rule |

**Rare rule.** The projection is reliable; the episode is non-silent and opened after the latest of the notification baseline, `activated_at` and the setting's `enabled_at`; the Film's row is not `stale`, has no unfolded merged row, and its snapshot of exactly this episode is `rare`; and either there is no earlier known airing day (first known) or at least `reminder.gap_days` covered days lie strictly between it and the episode's first day (returned). The covered days are those of the rarity projection. The 3-day gap of a subscribed Film never shortens this. A snapshot written after the episode opened adds the reason on a later pass.

`rare` and `rare_find` are one class: once per Film episode, kept across merged episodes. `find` (once per Film ever) does not suppress `rare_find`; both share the notification. An unreadable or unreliable projection or an unreadable Watchlist skips both; an unreadable Personal or Predictions skips `rare_find`; other kinds go on. A stored reason is never withdrawn.

**Feed.** Each kind is its own type and group key. An item with a rare reason carries `rare`: `{kind, startDay, previousDay, coveredDays}` (`previousDay` null: first known), plus `predictedRating` and `confidence` for `rare_find`. The page names a number of days only when both ends are known and every day between them is covered. Missing airings can make a Film look rarer; «first known» is not «never broadcast».

**Settings.** `rare` and `rare_find` follow the rules of `find`: a missing row is on, re-enabling moves `enabled_at`, nothing is backfilled.

A `person` reason is once per Film: after a notification of an earlier episode with any Person, later episodes do not repeat it ([ADR 0291 amendment 9](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md#amendment-9-2026-12-30-air-1153-person-is-once-per-film), AIR-1153).

A page row's `film` may carry `genres` (the stored `film_metadata` labels, shown as a line above the countries); absent when there are none or they are unreadable, and never in the brief list (AIR-1251).
