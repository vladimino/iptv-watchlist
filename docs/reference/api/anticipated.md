# «Особо жду» (`anticipated/1`)

The owner's subscription to a canonical Film ([ADR 0285](../../adr/0285-anticipated-films-are-a-separate-owner-preference.md)). Stored in `film_anticipation` (migration 0095, [schema](../data/d1-schema.md)). The routes sit behind the Worker's owner-only Access application and are called by no Scheduled Task; [`/mcp/site`](#mcp) reaches the same reader and writer (owner decision of 25 December 2026, [AIR-1124](https://trello.com/c/SRajoXRs)). The bell of `public/anticipated.js` reads and writes them on the programme cards, Finds cards and Film page ([UI projections](../../architecture/ui-and-read-models.md)).

## Read

`GET /api/anticipated` (and `HEAD`), `Cache-Control: no-store`:

```json
{"contract":"anticipated/1","items":[{"filmId":"<film.id>","ids":["<lid>","tmdb_603"],"subscribedAt":"2026-12-23T09:00:00.000Z","subscribedOn":"2026-12-23"}]}
```

`items` holds active subscriptions only. `ids` are the Film's trusted, non-conflicting `letterboxd`, `tmdb` and `tmdb_tv` claims in the typed card grammar. It is one bounded statement over the owner's rows and writes nothing ([read side effects](read-side-effects.md)). An absent or unreadable table or Diary domain (a Diary stage flipped but not open, or more than 5000 rows) answers `503 {"code":"anticipated_unavailable"}`, never an empty list.

## Write

`POST /api/anticipated` with exactly `{"id":"<typed film id>","anticipated":true|false}`.

| Check | Refusal |
| --- | --- |
| Method is `POST` | `405` |
| `Origin` equals the Worker's origin | `403` |
| `Content-Type` is `application/json` | `415` |
| Exactly `id` (`tmdb_<n>`, `tmdb_tv:<n>`, Letterboxd id or `film:<id>`) and `anticipated` (boolean), at most 512 characters | `400`, `invalid_request` |
| The existing identity read finds a canonical Film (a redirect is followed to the survivor; no title is read) | `409`, `film_not_in_catalog` |
| Identity and store are readable | `503`, `anticipated_unavailable` |

`true` inserts a row, or replaces it only when it is not active: an active row keeps its epoch. `false` deletes the row; no row is success. The answer is `{"filmId","anticipated","subscribedAt"}` read back after the write (`subscribedAt` is null when off). Writes are idempotent set-state and resolve in D1 commit order.

## MCP

On [`/mcp/site`](mcp.md#mcpsite-особо-жду-air-1124) the tool `anticipated_get` answers the same active list, and the admin action [`anticipated_bell`](admin-actions.md#особо-жду-bell-air-1124) sets or clears the bells of up to 25 Films at once, all or nothing, through the list form of the writer of the `POST` below, with the same identity rules and Events. The browser checks of the route (method, `Origin`, `Content-Type`) do not apply there.

## Events

A write that changes the active state publishes one `anticipated` or `unanticipated` [Event](../domain/events.md#anticipation-events-anticipated-unanticipated) in the same D1 batch as the change ([ADR 0285 Amendment 2](../../adr/0285-anticipated-films-are-a-separate-owner-preference.md#amendment-2-proposed-air-1066-a-bell-click-that-changes-the-subscription-publishes-an-event), Proposed). If the Event cannot be written, nothing changes and the answer is `503`, `anticipated_unavailable`. A request that changes nothing publishes nothing and does not depend on Events. The manual watched mark, the Diary and a merge publish nothing. A [list change over MCP](admin-actions.md#особо-жду-bell-air-1124) publishes one Event per changed Film, all in the one batch with all the changes.

## Manual watched mark

After a [`watched: true` mark](catalog.md#owner-watched-mark) the Film's subscription is deleted: in the same D1 batch as the fact when the mark writes it, alone when the value already was `true`. A refused or failed mark, or an effective value that stays `false`, deletes nothing. `watched: false` restores nothing. A client retry of a mark whose answer was lost repeats the delete.
