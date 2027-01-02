# Collections API and MCP

The owner's interface to the [Collections domain](../domain/collections.md) ([ADR 0321](../../adr/0321-collections-are-derived-from-provenance-and-exclusions.md) decisions 6 and 7). The browser API and `/mcp/site` share one command layer ([`src/collections-api.js`](../../../src/collections-api.js)) and one writer. A delivered route is not permission for a bulk import: see the [import runbook](../../runbooks/collections-import.md). Owner actions and imports publish [`collection` Events](../domain/events.md#collection-events-списки-air-1265); after a command the [milestone evaluator](../domain/collections.md#events-and-milestones) runs best-effort. The overview items and the collection answer carry `completedAt`: the date of the completion Event while the collection is complete, else `null` (also after a silent fill).

## Browser API

Owner only: the Worker verifies the Access JWT (audience `ADMIN_ACCESS_AUD`) and `ADMIN_OWNER_EMAIL` before any read or write; unconfigured answers `503`. GET and HEAD write nothing.

| Request | Answer |
| --- | --- |
| `GET /api/collections` | every collection with progress, `segments`, `sourceCount`, `unwatched` (`archive`, `soon`, `watchlist`: unwatched Films of each kind, overlapping; `null` = not read, never 0) and, under `programme`, `watchlist` or `release`, `matching` (unwatched Films holding all of them at once); query: `completed`, `overHalf`, `remainingPercentBelow`, `remainingCountBelow`, `programme`, `watchlist`, `release`, `sort`, `direction` |
| `GET /api/collections/<collectionId>` | progress, `collectionSources`, `imports`, one page of members; query: `watched`, `watchlist`, `programme`, `release`, `rated`, `rating`, `prediction`, `genre`, `country`, `started`, `anticipated`, `lastChance`, `rare`, `sourceKey`, `manual`, `year`, `yearFrom`, `yearTo`, `sort`, `direction`, `offset`, `limit` (≤200) |
| `GET /api/collections/exclusions?collectionId=` | global exclusions, and local ones of a collection |
| `GET /api/collections/exclusions?detail=1&q=&offset=&limit=` | one page (20, `limit` ≤200) of exclusions by Film title, a row per global or per-list exclusion: `filmId`, `title`, `year`, `removed`, `scope` (`global` or `list`), `collectionId`, `name`, `memberOf[]` (lists with a recommendation or manual addition), `hiddenIn[]` (lists with their own exclusion), `global` (the Film also has a global exclusion); plus `next` (offset or `null`), `lists[]` and `counts`. `q` matches the shown or original title over all exclusions |
| `GET /api/collections/unsettled?q=&offset=&limit=` | one page of the items that wait for the owner (`unresolved`, `refused` or `pending`, not dismissed, match runs left out): `importKey`, `itemKey`, `outcome`, `reason`, `title`, `year`, `tmdbId`, `collectionId`, `collectionName`; plus `next` and `counts`. `q` matches the supplied title |
| `GET /api/collections/candidates?importKey=&itemKey=&q=` | up to six TMDB movies for one item, searched as «Лимб» searches (a pasted movie link is read by id; without `q` the supplied TMDB id comes first), each with the card facts, `filmId` when the catalogue holds it and `removed`; `searchFailed` |
| `GET /api/collections/imports/<importKey>` | the import report; query: `outcome`, `after`, `limit` (≤200) |
| `GET /api/collections/selection?collection=<id>&collection=<id>` | `collections` (`id`, `name` of every collection, by name) and `ids`: the active members of the chosen ones (OR) as `film.id`, Letterboxd id, `tmdb_<n>` and `tmdb_tv:<n>`; an unknown id adds none. `facet=1` adds `facet.members` (every collection id to its active `film.id`s) and `facet.aliases` (each of those ids and typed ids to `film.id`) |
| `GET /api/collections/standing?collectionId=&film=<film.id>&film=…` (1 to 50) | per requested Film the stored flags `removed`, `global`, `local`, `manual`, `recommended` in that collection, from one set read, and `personal` (`watched` `{mark, coverage}`, `rating` `{state, value}`: the owner's own facts, never a forecast; `unavailable` when not read, never unmarked); a Film the catalogue does not know is left out |
| `GET /api/collections/film?filmId=<film.id>` | `filmId`, `globallyExcluded`, `removed` and every collection with `state` `active`, `excluded_local` or `not_member` (under a global exclusion the state is the one that returns when it is lifted) |
| `POST /api/collections` | one command |

Release state is read from Film metadata (`film_release`) and computed at read time: `released`, `unreleased` or `unknown`. A Film with no stored facts is `unknown`, which matches `release=unknown` only. `sources.release` is `read`; only where the release store does not exist is it `unavailable`, members carry `release: null` and a release filter is refused.

The collection answer also carries `members` (active members before filters) and `facets` (`years`, `genres`, `countries` of all active members), `facetCounts` (`genres` by genre key, within the filtered members; `countries` by code, with the country filter left out) and `rarityAvailable` (the rarity projection answers). Each item carries `rating`, `prediction`, `genres`, `countries`, `started` and `anticipated`. `started`, `anticipated` and `prediction` are read only when their filter is asked for (otherwise `null`); `rare` is read only when asked for and is not an item field; `sources` then names how the read went: `read`, `unavailable` (the filter is refused) or, for `prediction`, `incomplete` (only Films with a proven forecast are returned).

`sort` is `title` (default), `year`, `sources`, `added` or `rating`, with `direction` `asc` or `desc`; the order applies to the whole filtered collection before the page is cut, an absent value is last in both directions and ties end in title and `film.id`. `rating` is the owner's own rating, never a forecast; when the Personal facts of a member cannot be read it answers `collections_filter_unavailable`. MCP `collection_get` takes the same two arguments.

| Query | Values |
| --- | --- |
| `manual` | `true`: added by the owner (with or without an external source); `false`: the others |
| `rating` | `max3` (3.0 and less), `3.5`, `4`, `4.5` (at least), `none` (proven to have no rating, watched or not); kept for old addresses: `3` (3 to 3.5), `low` (2.5 and less) |
| `prediction` | `max3`, `3.5`, `4`, `4.5`, and `none` (proven to have no forecast; an unread or unproven one matches nothing), read independently of the owner's rating |
| `genre` | a genre name; repeat the key for several, all must hold (AND) |
| `country` | two-letter code; repeat the key for several, any may hold (OR) |
| `yearFrom`, `yearTo` | inclusive; a Film without a year matches neither |
| `lastChance` | `true`: the archive ends within 8 hours; a Film whose programme read is partial is not proven either way |
| `rare` | `true`: a «Редкий гость» ([airing rarity](../../adr/0322-airing-rarity-is-a-derived-per-film-projection.md)); refused while the projection gives no answer, an `unknown` Film never matches |
| `started`, `anticipated` | `true` |

MCP `collection_get` takes the several values as the arrays `genres` and `countries` (or one `genre`, `country`).

## Collection page

The address is `/collections/<number>` once migration 0129 is applied ([schema](../data/d1-schema.md#collection-numbers-migration-0129-prepared-and-not-applied)); before that it is `/collections/<collectionId>` and no answer carries a number. From the apply every collection object (browser API and MCP) has an additive `number`, `GET /api/collections/<number>` reads the same page as the id, the document of an id address answers 302 to the number (query kept), and links use the number. Commands, Events, presets and MCP keep naming `collectionId`.

`GET /collections/<collectionId>` serves the site document; [`public/collection-page.js`](../../../public/collection-page.js) draws the page over this API and the [programme cards](catalog.md); it does not read the programme index. Its filters are those of the main page: the «Жанры» and «Страны» pickers (the same component, counts from `facetCounts`), the «Год выпуска» fieldset (address `from`, `to`; an old `year` reads as both), «Последний шанс» and «Редкие гости» (the latter shown while `rarityAvailable`). «Моя оценка» and «Прогноз» offer «Любой · 3,0- · 3,5+ · 4+ · 4,5+ · без»; an old `rating=3` or `low` shows its own button while chosen. On a card only the poster and the title open the Film. See [UI and read models](../../architecture/ui-and-read-models.md#collection-page-air-1262).

A `POST` needs the Worker's own `Origin`, `X-IPTV-Admin-Action: collections`, `Content-Type: application/json` and at most 1 MiB. The body is `{action, ...}` with exactly these keys:

| `action` | Keys |
| --- | --- |
| `create` | `id` (`collection:<...>`), `name` |
| `rename` | `collectionId`, `name` |
| `delete` | `collectionId` |
| `add`, `exclude`, `restore` | `collectionId`, `filmId` |
| `exclusion_scope` | `collectionId`, `filmId`, `scope` (`global` or `list`): moves an exclusion |
| `match` | `importKey`, `itemKey` and exactly one of `filmId`, `tmdbId` |
| `dismiss` | `importKey`, `itemKey` |
| `exclude_global`, `restore_global` | `filmId` |
| `batch` | `change` (`add`, `remove`, `restore`, `exclude_global`, `restore_global`), `filmIds`, `collectionId` (the first three only); see [one change to many Films](#one-change-to-many-films-collection_members) |
| `import` | `importKey`, `collectionId`, `source`, `items` |
| `import_close` | `importKey` |

Every command is a set-state or keyed by an id, so a repeated call repeats nothing. Errors are `{error, message?}`: `collection_invalid` 400; `collection_unknown`, `collection_film_unknown`, `collection_source_unknown`, `collection_import_unknown` 404; `collection_conflict`, `collection_import_conflict`, `collection_import_closed`, `collection_write_conflict`, `collections_filter_unavailable` 409; `collections_too_large` 413; `collections_unavailable` 503.

## Overview page «Списки»

`/collections` ([`public/collections.js`](../../../public/collections.js)) is the only browser client of the overview. A card links to `/collections/<collectionId>`, the address of the collection page.

- Ring: gray at 0, red below 25%, yellow from 25%, blue when the remainder is below the «почти завершены» limit ([owner setting](#limits)), green only when every member is watched. The colour compares exact counts; the number is the floored percent. Unreadable Personal facts show «—».
- Bar: watched, released and unwatched, future, unknown release date. Unknown is its own part, never counted as released or future. The future part (its legend label and segment) opens the list page with `watched=no&release=unreleased`.
- Counters under the legend: unwatched «В архиве N», «Скоро N», «Watchlist N», each opening the list page with `watched=no` and `programme=archive`, `programme=soon` or `watchlist=1`. A zero or unread count is not shown; a line above the cards says when the programme or the Watchlist was not read (or read only partly). One set of reads answers all cards.
- Sidebar: «Все», «Больше 50%», «Почти завершены», «Осталось мало» (fewer than N films left), «Завершены»; «Показы» (all, archive, soon), «Только Watchlist». The last two must hold for one unwatched Film; while either is on, each card shows the number of such Films and «Открыть», which opens the list page with `watched=no` and the same conditions. Progress and the bar do not change. Opening the list page this way does not change its remembered filters. Both remainder views include completed collections and never an empty one.
- Layout: the heading with «＋ Новый список», then the number of shown lists and the sorting above the cards. With no list at all and no filter, a card offering to create the first one replaces the toolbar and the header button.
- Search by a part of the name (case and ё/е aside), over the answered lists with no new read; the count and the empty state follow it. It is in the address (`q`) and is not remembered; «Сбросить» leaves it, as on «Люди», and it has its own clear.
- Sorting: name, progress and remainder, each progress and remainder direction.
- Filters and sorting are in the address and remembered in the browser (`iptv.filters.lists`). The limits are not: see below.
- Create, rename and delete (icon buttons «Переименовать» and «Удалить»); delete asks first. A repeated submit of one «Новый список» dialog sends the same id.
- A filter that cannot be answered is shown as unavailable with a retry, never as an empty list. Under «Показы», a partly read programme (`sources.programme` `incomplete`) is said to make the result possibly incomplete, empty or not.
- Closing a dialog while its command is on the way still reads the list again.

### Limits

Two [owner settings](../data/d1-schema.md#owner-settings-migration-0114), one value for every device: `collections.near_percent` (a whole percent, 1 to 50) and `collections.few_count` (1 to 999 films), 5 and 5 by default. They are changed in Admin only; the overview shows no control for them.

`GET /api/collections/limits` answers `{nearPercent, fewCount, state}` behind the same owner gate and writes nothing. `state` is `saved` (at least one value is the owner's), `default`, or `unavailable`: the store could not be read, 5 and 5 stand in and the page says so. The page asks until it gets a readable value once.

## Admin section «Списки»

`/admin/collections` has two tabs, «Исключения» and «Нерешённые», reads the exclusion, unsettled and candidate routes above and the catalogue search, and writes only `restore`, `restore_global`, `exclusion_scope`, `match` and `dismiss`, each after a confirmation in place. Exclusions are created elsewhere. Sources and recommendations cannot be removed. Imports are read, continued and closed through `/mcp/site`. The overview [limits](#limits) are edited on `/admin/settings`.

`exclusion_scope` moves one exclusion in one batch with its Event: `global` turns the local exclusion of `collectionId` into the global one; `list` turns the global one into a local exclusion there, so every other list with provenance shows the Film again unless it has its own exclusion. Provenance is untouched. The two exclusions are independent decisions, so a move never lands on an existing one: with a global exclusion a local row cannot be made global, and a global one cannot be moved to a list that has its own. Then, and without the exclusion it moves from, the answer is `changed: false` with `reason` (`already_excluded` or `no_exclusion`) and nothing is written; the page does not offer such a move.


`match` runs a one-item import (key `match:<uuid>`) of the item's own source into its collection, so the recommendation, the [admission proof](../domain/collections.md#resolution-and-admission) of a movie outside the catalogue and the outcome rules are the import's. The waiting item then takes that outcome and leaves the queue, also when the Film stays hidden by an exclusion. The supplied year is not applied: the owner chose the Film. A refusal or a temporary failure answers `changed: false` with `reason`, leaves the item waiting and leaves no open import. An item answered earlier (another tab, a repeat) gives `changed: false` with `answered: true` and that earlier outcome and Film. `dismiss` («Не фильм») stores the item as `refused` with reason `owner_not_film`, which the queue leaves out. Both work on a processed or closed import; an open import whose last pending item they answer becomes `processed`. A later import of the same publication under a new key reports the item again.

## Film page and main page

The programme page (`public/film-lists.js`) is a client of these routes. The Film header has the line «В списках:» (links to the Film's active lists, under the production countries; no line when there is none, an unread state says so) and the dialog «Управление списками»: the Film's title, original title and year, a case-insensitive search by part of the list name, «Входит в списки: N из M» over all lists, and a scrolling list of checkboxes that saves each change at once: checking restores a local exclusion and, if nothing else puts the Film there, records the owner's `add`; unchecking is `exclude` (local); «Исключить из всех списков…» is `exclude_global` after a confirmation, and under it the boxes are locked until `restore_global`. «Сохранено» is shown only after a successful answer; a failed or lost write shows the stored state and «Повторить». The popup shows only a state it has read: when the newest read fails it says «Не удалось прочитать списки» with a retry instead of checkboxes. A saved change also reads the Events journal, so its [collection Event](../domain/events.md) toasts. A collection name links to `/collections/<encodeURIComponent(collectionId)>`, the [collection page](#collection-page). The main page filter is in [programme filters](../domain/programme-filters.md#списки-main-page-only).

## Import

- `source`: `{sourceKey, name, url}`. The key names the publication, not the edition; the first stored name and URL stay. The server reads no web page.
- `items` (1 to 2000): `{itemKey, filmId?, tmdbId?, externalScheme?, externalValue?, title?, year?}`. `externalScheme` is not `tmdb` (use `tmdbId`, a movie id). Title and year are never identity.
- One call stores the items and takes one [bounded step](../domain/collections.md#resolution-and-admission) (`/api/collections`), or several (`/mcp/site`, [below](#run-of-several-steps)). Repeat the same call while `import.state` is `open`. The same key with a different content is refused.

The report: `import`, `counts` by outcome (`added`, `already_member` with `sourceIsNew`, `excluded_local`, `excluded_global`, `hidden_removed`, `unresolved`, `refused`, `pending`), a page of `items` (`next`), `newlyAdmittedFilms`, `size {before, after}` and, after a step, `step {settled, admissionAttempts, pendingReasons, stoppedBy}`.

## `/mcp/site`

Read-only tools: `collection_list`, `collection_get` (`id`), `collection_exclusions` and `collection_import_get` (`importKey`), with the arguments of the matching GET. An answer above 512 KiB is refused.

`run` takes only the returned `confirmation`, not the action's arguments ([what it accepts](admin-actions.md#mcp-admin_preview-and-admin_execute)). Writes are [`admin_preview` / `admin_execute`](admin-actions.md#mcp-admin_preview-and-admin_execute) actions: `collection_create` (the id is derived from the `idempotencyKey`), `collection_rename`, `collection_delete`, `collection_member` (`add`, `remove` = local exclusion, `restore`), `collection_global_exclusion`, [`collection_members`](#one-change-to-many-films-collection_members), `collection_import`, `collection_import_close`. A repeated `run` of an executed confirmation answers `replayed: true` and writes nothing, except `collection_import`, where each `run` takes the next steps of the same items. Its confirmation lasts one hour (others ten minutes). That holds only until the confirmation expires: afterwards `run` is `confirmation_expired` and writes nothing, and the import is read with `collection_import_get`. `collection_delete` refuses (`state_changed`) a collection renamed since `confirm`.

### One change to many Films: `collection_members`

AIR-1324. The batch form of `collection_member` and `collection_global_exclusion`: one preview, one `confirm`, one `run` for the whole list, with no per-Film step. Creating a collection stays its own action (`collection_create`), so filling a new list takes two confirmed actions.

- Arguments of preview and confirm: `collectionBatchChange` (`add`, `remove`, `restore`, `exclude_global`, `restore_global`), `collectionFilmIds` (1 to 1000 `film:` ids) and `collectionId` (required for the first three, refused for the global two). 1000 ids are about 44 KB of the 64 KiB request.
- The client chooses the Films with [`film_search`](mcp.md) (filters by year, own rating, genre; 50 a page, its items carry `year` but not the rating or genres) or `collection_get` (items carry `year`, `rating`, `genres`; 200 a page) and follows `next` to the end. The server takes ids only.
- All or nothing: an unknown id refuses the list (`collection_film_unknown` with `filmIds`). A merged id resolves to its survivor, and a Film named twice counts once. No admission, TMDB read or prediction.
- Each Film follows the single-Film rules: an addition records manual provenance and lifts no exclusion; `remove` is a sticky local exclusion; global and local exclusions are independent.
- The preview answers `requested`, `films`, `changing`, visibility counts `before` and `after`, `size {before, after}` of the collection and per Film `{filmId, title, year, before, after, write}`. Visibility is `active`, `not_member`, `excluded_local`, `excluded_global` or `hidden_removed`.
- The confirmation holds each Film's resolved identity and stored facts. At `run` a merged Film, or a Film that still needs the change and whose facts moved, refuses the whole list (`state_changed` with `filmIds`). A Film already as asked is a no-op. A write that wins between that read and the batch is `collection_write_conflict` and nothing of the package is written. Preview and confirm again.
- The writes and the one [`batch` Event](../domain/events.md#collection-events-списки-air-1265) are one D1 batch. Milestones are evaluated once afterwards.
- The answer: `changed`, `changedFilmIds`, `unchangedFilmIds`, `size`, and `readback` (`films` as `[filmId, visibility]`, `members`). A repeated `run` answers `replayed: true`.

An MCP request is at most 64 KiB, so a long list is split into several import keys; the source key stays the same.

### Run of several steps

A `collection_import` `run` takes bounded steps until nothing is left to try or a bound ends it (`src/collections-import.js`, `runImportRun`). The answer adds `remaining` (pending items), `next` while the import is open, and `step {steps, settled, admissionAttempts, temporary, pendingReasons (first 50), stoppedBy}`; `counts` are the totals.

| `step.stoppedBy` | Meaning |
| --- | --- |
| `null` | nothing is pending |
| `call_budget` | the query or time budget of one call (7,500 weighted D1 queries, 45 s) |
| `temporary_failures` | what is left failed temporarily, or ten temporary failures with nothing settled between them |
| `confirmation_expired` | the confirmation ended during the run; nothing more started |
| a systemic code | closed admission or a closed import, as in one step |

An item that failed temporarily is not tried again in the same run. The budget is charged per item (10) and per admission (140): offline, batch statements counted one each, one admitted item measured 64 queries on the admin path (`tests/collections-api.mjs`) and a catalogue hit about 3; each query or batch is at most one subrequest, as is each TMDB read. The bounds are checked before an item is taken. The movie documents of the taken items are read up to five at a time; what was taken is admitted and settled, except that after the confirmation's expiry no admission and no write of what was read starts.

Two runs of one import may overlap: an item is settled only while pending and admission is one per identity. After a lost reply, repeat the same `run`.
