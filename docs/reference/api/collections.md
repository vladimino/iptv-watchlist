# Collections API and MCP

The owner's interface to the [Collections domain](../domain/collections.md) ([ADR 0321](../../adr/0321-collections-are-derived-from-provenance-and-exclusions.md) decisions 6 and 7). The browser API and `/mcp/site` share one command layer ([`src/collections-api.js`](../../../src/collections-api.js)) and one writer. A delivered route is not permission for a bulk import: see the [import runbook](../../runbooks/collections-import.md). No Collections Event is published yet.

## Browser API

Owner only: the Worker verifies the Access JWT (audience `ADMIN_ACCESS_AUD`) and `ADMIN_OWNER_EMAIL` before any read or write; unconfigured answers `503`. GET and HEAD write nothing.

| Request | Answer |
| --- | --- |
| `GET /api/collections` | every collection with progress; query: `completed`, `overHalf`, `remainingPercentBelow`, `remainingCountBelow`, `programme`, `watchlist`, `release`, `sort`, `direction` |
| `GET /api/collections/<collectionId>` | progress, `collectionSources`, `imports`, one page of members; query: `watched`, `watchlist`, `programme`, `release`, `rated`, `sourceKey`, `year`, `sort`, `direction`, `offset`, `limit` (≤200) |
| `GET /api/collections/exclusions?collectionId=` | global exclusions, and local ones of a collection |
| `GET /api/collections/exclusions?detail=1` | one entry per excluded Film: title, year, `removed`, `global`, `local[]` and `memberOf[]` (every collection with a recommendation or manual addition, so what a restore brings back) |
| `GET /api/collections/history?collectionId=` | `sources[]` (per collection, with the number of Films) and the newest 200 `imports[]` with source name, URL and counts by outcome; `more` |
| `GET /api/collections/unsettled?collectionId=&afterImport=&afterItem=` | 50 import items that are `unresolved`, `refused` or `pending`, with `current`: what the catalogue says now by the import's identity rule (`admissible` only for a `pending` item, `absent` for a settled one whose Film the catalogue does not hold, `unidentified`, `member`, `not_member`, `excluded_local`, `excluded_global`, `hidden_removed`). The stored outcome does not change |
| `GET /api/collections/imports/<importKey>` | the import report; query: `outcome`, `after`, `limit` (≤200) |
| `GET /api/collections/selection?collection=<id>&collection=<id>` | `collections` (`id`, `name` of every collection, by name) and `ids`: the active members of the chosen ones (OR) as `film.id`, Letterboxd id, `tmdb_<n>` and `tmdb_tv:<n>`; an unknown id adds none |
| `GET /api/collections/film?filmId=<film.id>` | `filmId`, `globallyExcluded`, `removed` and every collection with `state` `active`, `excluded_local` or `not_member` (under a global exclusion the state is the one that returns when it is lifted) |
| `POST /api/collections` | one command |

`release` is `unavailable` until a release reader is connected, so a release filter is refused.

A `POST` needs the Worker's own `Origin`, `X-IPTV-Admin-Action: collections`, `Content-Type: application/json` and at most 1 MiB. The body is `{action, ...}` with exactly these keys:

| `action` | Keys |
| --- | --- |
| `create` | `id` (`collection:<...>`), `name` |
| `rename` | `collectionId`, `name` |
| `delete` | `collectionId` |
| `add`, `exclude`, `restore` | `collectionId`, `filmId` |
| `exclude_global`, `restore_global` | `filmId` |
| `import` | `importKey`, `collectionId`, `source`, `items` |
| `import_close` | `importKey` |

Every command is a set-state or keyed by an id, so a repeated call repeats nothing. Errors are `{error, message?}`: `collection_invalid` 400; `collection_unknown`, `collection_film_unknown`, `collection_source_unknown`, `collection_import_unknown` 404; `collection_conflict`, `collection_import_conflict`, `collection_import_closed`, `collection_write_conflict`, `collections_filter_unavailable` 409; `collections_too_large` 413; `collections_unavailable` 503.

## Admin section «Списки»

`/admin/collections` reads the three routes above and the import report, and writes only the commands of this page: `restore`, `restore_global`, `add` (manual, from the catalogue search), `import` (one more step of an open import, sent with its stored items) and `import_close`, each after a confirmation in place. It has no identity resolution of its own: a manual addition leaves the import item as it was and records no source. Exclusions are created elsewhere. Sources and recommendations cannot be removed.

## Film page and main page

The programme page (`public/film-lists.js`) is a client of these routes. The Film page has the section «Входит в списки» and a popup of checkboxes that saves each change at once: checking restores a local exclusion and, if nothing else puts the Film there, records the owner's `add`; unchecking is `exclude` (local); «Исключить из всех списков…» is `exclude_global` after a confirmation, and under it the boxes are locked until `restore_global`. «Сохранено» is shown only after a successful answer; a failed or lost write shows the stored state and «Повторить». The popup shows only a state it has read: when the newest read fails it says «Не удалось прочитать списки» with a retry instead of checkboxes. A collection name links to `/collections/<encodeURIComponent(collectionId)>`, the collection page of AIR-1262; until that page is delivered the address answers 404. The main page filter is in [programme filters](../domain/programme-filters.md#списки-main-page-only).

## Import

- `source`: `{sourceKey, name, url}`. The key names the publication, not the edition; the first stored name and URL stay. The server reads no web page.
- `items` (1 to 2000): `{itemKey, filmId?, tmdbId?, externalScheme?, externalValue?, title?, year?}`. `externalScheme` is not `tmdb` (use `tmdbId`, a movie id). Title and year are never identity.
- One call stores the items and takes one [bounded step](../domain/collections.md#resolution-and-admission). Repeat the same call while `import.state` is `open`. The same key with a different content is refused.

The report: `import`, `counts` by outcome (`added`, `already_member` with `sourceIsNew`, `excluded_local`, `excluded_global`, `hidden_removed`, `unresolved`, `refused`, `pending`), a page of `items` (`next`), `newlyAdmittedFilms`, `size {before, after}` and, after a step, `step {settled, admissionAttempts, pendingReasons, stoppedBy}`.

## `/mcp/site`

Read-only tools: `collection_list`, `collection_get` (`id`), `collection_exclusions` and `collection_import_get` (`importKey`), with the arguments of the matching GET. An answer above 512 KiB is refused.

Writes are [`admin_preview` / `admin_execute`](admin-actions.md#mcp-admin_preview-and-admin_execute) actions: `collection_create` (the id is derived from the `idempotencyKey`), `collection_rename`, `collection_delete`, `collection_member` (`add`, `remove` = local exclusion, `restore`), `collection_global_exclusion`, `collection_import`, `collection_import_close`. A repeated `run` of an executed confirmation answers `replayed: true` and writes nothing, except `collection_import`, where each `run` takes the next step of the same items. That holds only until the confirmation expires: afterwards `run` is `confirmation_expired` and writes nothing, and the import is read with `collection_import_get`. `collection_delete` refuses (`state_changed`) a collection renamed since `confirm`.

An MCP request is at most 64 KiB, so a long list is split into several import keys; the source key stays the same.
