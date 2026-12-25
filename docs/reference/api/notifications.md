# Notification Center (`notifications/1`)

The owner's feed of viewing opportunities, separate from Events and the Monitor ([ADR 0291](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md) section 9, AIR-1072). Notifications are written by the hourly [reconciling step](../../architecture/persistence-and-migration.md#notification-center-state-adr-0291-stage-1-behind-notifications-default-off); these routes read them and change only the read state, the type settings and (stage 2) the Person subscriptions. There is no `rare` setting, no MCP tool, Event, email or push. The UI is described in [UI and read models](../../architecture/ui-and-read-models.md#notification-center-stage-1-adr-0291-air-1073-behind-notifications-default-off).

**Flag.** With [`NOTIFICATIONS`](../feature-flags.md) not exactly `on` every route below answers `404` and reads nothing. The routes sit behind the Worker's owner-only Access application. All answers are `Cache-Control: no-store`.

## Feed

`GET /api/notifications?cursor=` (and `HEAD`). Newest first by (`createdAt`, `id`), 20 per page:

```json
{"contract":"notifications/1","unread":3,"latestId":42,"next":"2026-12-24T09:00:00.000Z_23","items":[
 {"id":42,"filmId":"<film.id>","episodeAt":"…","createdAt":"…","readAt":null,
  "reasons":[{"kind":"find","addedAt":"…","addedLater":false,"details":{"predictedRating":4.5,"confidence":"medium","firstShow":{"startMs":0,"channelId":"…","channel":"…"}}}],
  "film":{"title":"…","titleState":"resolved","originalTitle":"…","year":2024,"poster":null},
  "availability":{"state":"available","nextStartMs":null,"appearsAtMs":null,"archiveUntilMs":0}}]}
```

| Field | Meaning |
| --- | --- |
| `unread` | Unread notifications (not Films, shows or reasons), over the whole store |
| `latestId` | The newest notification id, `null` when there is none; the `upTo` of "mark all" |
| `next` | Opaque cursor of the next page, `null` on the last one; a malformed cursor is `400` |
| `filmId` | The surviving canonical Film: a stored id that was merged since is resolved through `film_redirect` |
| `reasons` | `anticipated`, `find` or `person`, oldest first. A `person` reason's `details` is `{personId, name, roles, firstShow}` (`roles`: `actor`, `director`; `name` may be `null`; the id is the one of that moment). `addedLater`: appended after the notification was created. `details` is the fact recorded at that moment |
| `film` | Current canonical display title. `titleState` is `resolved`, `title_missing` (with `titleFallback`, the original title), `title_conflict` or `unavailable` |
| `availability` | **Current** availability from the by-film reader ([ADR 0114](../../adr/0114-film-availability-lifecycle.md) states `available`, `soon`, `unavailable`), or `{"state":"unknown"}` when it cannot be proven, including an incomplete read that found no show |

`GET /api/notifications?unread=1&cursor=` (AIR-1141) is the same document holding only unread notifications, over the whole history, in the same order with the same cursor; `unread` and `latestId` still describe the whole store. The cursor is a position, so marking rows read between two pages skips nothing. It reads the unread rows through the partial index `notification_unread` and sorts them, so its cost follows the unread count. Any other value of `unread` is `400`.

## Read state

Per notification, shared by all devices. Only these two requests change it.

- `POST /api/notifications/{id}/read` with `{"read":true|false}`: idempotent; a read notification keeps its first `readAt`. Answers `{"id","readAt","unread"}`; an unknown id is `404`, `notification_not_found`.
- `POST /api/notifications/read-all` with `{"upTo":<notification id>}`: marks every unread notification with an id not greater than `upTo` (send the feed's `latestId`, so one that arrived later stays unread). Answers `{"unread"}`.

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
