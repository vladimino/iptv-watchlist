# Notification Center (`notifications/2`)

The owner's feed of viewing opportunities, separate from Events and the Monitor ([ADR 0291](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md) section 9, AIR-1072). Notifications are written by the hourly [reconciling step](../../architecture/persistence-and-migration.md#notification-center-state-adr-0291-stage-1); these routes read them and change only the read state, the type settings and (stage 2) the Person subscriptions. There is no `rare` setting, no MCP tool, Event, email or push. The UI is described in [UI and read models](../../architecture/ui-and-read-models.md#notification-center-stage-1-adr-0291-air-1073).

**Access.** The routes sit behind the Worker's owner-only Access application. All answers are `Cache-Control: no-store`. There is no feature flag: the temporary `NOTIFICATIONS` flag is [retired](../feature-flags.md) (AIR-1142).

## Groups (AIR-1143)

The feed is grouped by reason. It replaced the flat `notifications/1` page; `public/notifications.js` is its only client. A notification is in **exactly one** group, decided by priority: `anticipated`, then `person`, then `find`; between two Persons the earlier reason wins, then the smaller stored id. A stored Person or Film id that was merged since answers as its survivor. So the group counts of a view add up to its total. Nothing about groups is stored.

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
| `unread=1` | Only unread notifications (AIR-1141), over the whole history: the same groups, `count` and order computed over them |
| `cursor=` | The next page of groups (`nextGroups`) |
| `upTo=<id>` | Leaves out notifications newer than `id`, from the rows and the group counts. The page sends its view's `latestId` with every later page, so what it counts is what its "mark read" marks. `unread`, `total` and `latestId` still describe the whole store. Not combined with `brief` |
| `group=<key>&cursor=` | One group, 20 rows per page after the item cursor (`next`): `{contract, group, unread, total, latestId, items, next}`. Keys: `anticipated`, `find`, `person:…` |
| `brief=1` | The header list: 5 groups of 2 rows, titles only (`id`, `filmId`, `createdAt`, `readAt`, `film`), no availability read. Not combined with `group` or `cursor` |

A malformed cursor, group or `upTo`, or another value of `unread` or `brief`, is `400`.

| Field | Meaning |
| --- | --- |
| `unread`, `total` | Unread and all notifications (not Films, shows or reasons), over the whole store |
| `latestId` | The newest notification id, `null` when there is none; the `upTo` of the "mark read" requests |
| `kind`, `person` | `anticipated`, `find` or `person`; a `person` group has the surviving id and current name (the name recorded with the reason only when the current record has none). No gender or role |
| `count`, `unread` of a group | Notifications of the group in this view, and the unread ones |
| `also` | The other reasons of the notification: `{kind}` or `{kind:"person",person}` |
| `find` | The predicted rating and confidence recorded with the `find` reason, else `null` |
| `addedLater` | Some reason was appended after the notification was created (ADR 0291 decision 4) |
| `film` | Current canonical display title. `titleState` is `resolved`, `title_missing` (with `titleFallback`, the original title), `title_conflict` or `unavailable` |
| `showing` | **Current** availability from the by-film reader ([ADR 0114](../../adr/0114-film-availability-lifecycle.md)): `recording` (the ready show that stays longest), `soon` (on air or within 24 hours; the show whose recording appears first), `later` (the next known show, further than 24 hours), `none`, or `unknown`; with `startMs` and `channel` for the first three. An incomplete read never says `none`. The reader is asked 10 Films at a time, so its caps (50 shows per Film, 500 per request) are not exhausted by the page itself |

**Cost.** Every request is a fixed number of statements. Without a new index or stored group, counting per group reads every notification of the view once, with one primary-key lookup of its reasons: the unread view and the header list cost the unread count (partial index `notification_unread`), the all view costs the history. A group page walks the feed index `notification_feed` and stops at a full page (worst case, a group with few old rows: one pass over the history). Measured offline on SQLite at 10,000 notifications (1,400 unread): all groups about 30 ms and 50,000 full-scan steps, unread groups about 6 ms, a dense group page about 1 ms, a group with no match about 10 ms. These are not D1 production measurements.

## Read state

Per notification, shared by all devices. Only these two requests change it.

- `POST /api/notifications/{id}/read` with `{"read":true|false}`: idempotent; a read notification keeps its first `readAt`. Answers `{"id","readAt","unread"}`; an unknown id is `404`, `notification_not_found`.
- `POST /api/notifications/read-all` with `{"upTo":<notification id>}` and optionally `"group":<key>`: marks every unread notification (of that group, as it is decided at write time) with an id not greater than `upTo`, so one that arrived after the view was read stays unread. Answers `{"unread"}`. It cannot be undone by one request; the UI asks first.

## Settings

`GET /api/notification-settings` answers `{"contract":"notification-settings/1","settings":[{"kind":"anticipated","enabled":true},{"kind":"find","enabled":true}]}`. A type with no stored row is enabled. Once the table of migration 0105 exists the list ends with a third type, `person`, and the POST accepts it; before that it is neither listed nor accepted. Disabling `person` stops new `person` reasons; re-enabling it adds the reasons for the subscribed Persons' unwatched Films then in the programme (unlike the other types, this backfills).

`POST /api/notification-settings` with `{"kind":"anticipated"|"find"|"person","enabled":true|false}` answers the same document. Re-enabling a disabled type moves its `enabled_at` to now, so nothing is backfilled; repeating "on" changes nothing. These routes never write the pass row, so they cannot complete the baseline.

## Person subscriptions (`person-subscriptions/1`, stage 2)

The storage side of the Person bell (AIR-1135); the [UI](../../architecture/ui-and-read-models.md#stage-2-the-person-bell-air-1136-adr-0291-step-9) is AIR-1136. With the table of migration 0105 absent both methods answer `503`, `person_subscriptions_unavailable`.

- `GET /api/person-subscriptions` (and `HEAD`): `{"contract":"person-subscriptions/1","subscriptions":[{"personId":"person:…","subscribedAt":"…"}]}`, oldest first. `personId` is the surviving Person: a stored id that was merged since is resolved through `person_redirect`.
- `POST /api/person-subscriptions` with `{"personId":"person:…","subscribed":true|false}`: idempotent set-state; answers `{"personId","subscribed","subscribedAt"}` with the surviving id. A repeated "on" keeps `subscribedAt`; "off" by any id of the Person removes the subscription. "On" for an id that holds no `person_record` is `404`, `person_not_found`.

After an "on" the Worker answers first and then runs the reconciling step for that Person (`reconcilePersonNotifications`, `ctx.waitUntil`), best effort: the unwatched Films already in the programme get their notification without waiting for the tick. The step never writes `notification_pass`; before the baseline, or when the last full pass is older than 48 hours, it does nothing. The hourly pass is its retry. It logs one `notification_person_step` line without ids or titles.

## Refusals

| Check | Refusal |
| --- | --- |
| Method | `405` |
| POST: `Origin` equals the Worker's origin | `403` |
| POST: `Content-Type` is `application/json` | `415` |
| POST: exactly the listed keys and types, at most 512 characters (Person subscriptions: 1024) | `400` (`invalid_request` for the shape) |
| The store is readable | `503`, `notifications_unavailable`; never an empty feed |

GET and HEAD issue only `SELECT` statements ([read side effects](read-side-effects.md)).
