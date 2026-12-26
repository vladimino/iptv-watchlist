# Favourite channels (`channel-favourites/1`)

The owner's favourite channels of «Программа» ([ADR 0294](../../adr/0294-owner-favourite-channels-on-the-programme-section.md), `src/channel-favourites.js`). Stored in `channel_favourite` (migration 0102, [schema](../data/d1-schema.md#favourite-channels-migration-0102)), keyed by the XMLTV channel id; presence of a row is membership. The routes sit behind the Worker's owner-only Access application and are called by no Scheduled Task. The sidebar category and the star of ADR 0294 on `/guide` use these routes.

## Read

`GET /api/channel-favourites` (and `HEAD`), `Cache-Control: no-store`:

```json
{"contract":"channel-favourites/1","items":[{"channelId":"ch001","addedAt":"2026-12-24T09:00:00.000Z"}]}
```

`items` is ordered by `addedAt`, then `channelId`. It is one bounded statement and writes nothing ([read side effects](read-side-effects.md)). A `HEAD` answers the status of the `GET` without a body.

## Write

`POST /api/channel-favourites` with exactly `{"channelId":"<XMLTV id>","favourite":true|false}`.

| Check | Refusal |
| --- | --- |
| Method is `GET`, `HEAD` or `POST` | `405` |
| `Origin` equals the Worker's origin | `403` |
| `Content-Type` is `application/json` | `415` |
| The body is at most 2048 characters and is JSON | `400` |
| Exactly `channelId` (1 to 100 characters, no U+0000) and `favourite` (boolean) | `400`, `invalid_request` |
| The store is readable and writable | `503`, `channel_favourites_unavailable` |

The id is not checked against the guide or `epg_channel`. `true` inserts a row and keeps the first `addedAt` when one exists. `false` deletes the row; no row is success. The answer is the membership read back in the same batch:

```json
{"contract":"channel-favourites/1","channelId":"ch001","favourite":true,"addedAt":"2026-12-24T09:00:00.000Z"}
```

`addedAt` is `null` when `favourite` is `false`.

## MCP (`/mcp/site`)

Owner decision of 25 December 2026 ([AIR-1125](https://trello.com/c/8qbovUNE)): the owner's assistant reads and changes the favourites and searches the programme within them. All three use the service of these routes (`src/channel-favourites.js`); there is no second writer: the route writes a list of one through `setChannelFavourites`.

- `favourite_channels_get {limit?, cursor?}` (read only, at most 200 a page, default 100): `{total, channels: [{channelId, addedAt, name, inProgramme}], nextCursor}` in the order above. `name` is `null` when neither the channel catalog nor the programme names the id; `inProgramme` is `null` when the programme window is unreadable.
- The action `channel_favourite` of [`admin_preview` / `admin_execute`](admin-actions.md#favourite-channels-air-1125): add or remove up to 200 channels at once, all or nothing.
- `programme_search {favouritesOnly: true}` keeps only shows on favourite channels, together with the other filters. A cursor belongs to the list it was issued for: after a change it is refused. A readable empty list gives an empty result.

An unreadable list is the refusal `channel_favourites_unavailable` in all three, never an empty list, an empty search or `favourite: false`.

## Unavailable

`503 {"error":"The favourite channels are not readable right now","code":"channel_favourites_unavailable"}` answers `GET` and a valid `POST` when the table is absent (before migration 0102 is applied, [plan](../../runbooks/channel-favourite-0102-apply.md)), the database cannot be read or written, or the stored list exceeds 5000 rows (`GET`). It is never an empty list or `favourite: false`, and no other route depends on the table.
