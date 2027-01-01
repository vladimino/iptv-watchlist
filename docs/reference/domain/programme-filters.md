# Programme period filter and shortlist

Contract of the main page filters that depend on film availability. They consume the single lifecycle of [ADR 0114](../../adr/0114-film-availability-lifecycle.md) ([film availability](film-availability.md)); this page does not redefine it. Implementation: `public/app.js` (`filmLifecycle`, `periodShows`, `shortlistAvailability`, `buildShortlist`), `public/index.html`. Tests: `tests/period-filter.mjs`, `tests/shortlist.mjs`.

## Period selector «Все показы / Архив / Скоро»

The selector is a **film-level** filter, not a filter on single shows:

| Value (`period=`) | Label | Films it keeps |
| --- | --- | --- |
| `all` (default, not written to the URL) | Все показы | Films that are `available` or `soon`: the union of the two sets below |
| `archive` | Архив | Film state `available`: a show has ended and is inside the 72-hour catch-up (counted from the show start) |
| `soon` | Скоро | Film state `soon`: no ready archive, and a show is on air or starts inside the rolling next 24 hours |

- **The sets never overlap.** A film with a ready archive is `archive` however many repeats follow; a repeat never moves it to «Скоро». A film with only a show on air is «Скоро» until the show's effective end (the EPG end, else start plus the film runtime), then `archive`, with no EPG reload: the state is computed from the clock, and the quiet refresh tick rebuilds the grid and the shortlist when a film crosses the boundary.
- **Counters and cards are the same sets.** The three counters, the visible cards, the result summary and the shortlist read `periodShows(film, period)`, which reads only the lifecycle (`filmLifecycle`, built on `filmAvail` and the shared `FilmAvailability` module). A film in `all` shows its ready recordings in the «АРХИВ» group and its on-air or upcoming shows in «ДАЛЬШЕ» (for an archive film that group is information about a repeat).
- **Windows are elapsed time.** The rolling 24 hours and the 72-hour catch-up are millisecond arithmetic: 23:50 Madrid, a 23-hour or 25-hour DST day and midnight are not special cases. The stored 168-hour retention and the 24-hour hot processing are unchanged and are not product horizons.
- **Unscheduled and black zone.** `view=watchlist` («включить без показа») lists a film with no show in the window under «Все показы» only, and only when it is switched on; such a film is never listed under «Архив» or «Скоро», and never when a channel is selected (a channel needs a show). The black zone keeps listing the watchlist under every tab with the «Архив» and «Скоро» counters at 0. The lifecycle reads no shows in the black zone.
- **Counters do not depend on the selected tab.** The three counters are fixed by the other filters (search, genres, channels, prediction thresholds and so on) and never by which tab is selected: choosing «Скоро» or «Архив» changes the visible list, not a counter. For films with at least one show in the window, «Все показы» equals «Архив» plus «Скоро». The facet options (genres, mechanics, moods, channels) are counted for the selected tab, as the list they will produce.

## Channel filter

With channels selected (OR across channels) a film's state is the lifecycle over **the shows on the selected channels only**, as in the Finds: a recording on another channel is not an archive for a viewer who chose this channel, and a repeat on the chosen channel is the only show there («Скоро» when it is on air or starts within the next 24 hours, with no archive on a selected channel). A film passes the channel filter when it has a show on a selected channel in the window; the tab then chooses its archive or soon part, so the channel constraint is the same for all three tabs. The cards, the show groups, the archive deadline («последний шанс», «Сначала исчезающие») and the shortlist read the same channel-scoped state and list only the shows of the selected channels. A channel is offered as an option under a tab when its own shows put the film into that tab's state.
- **«Последний шанс»** and the sort «Сначала исчезающие» read the archive deadline only (`archiveDeadline`: the latest ready start + 72 h). A «Скоро» film has no deadline: it is never a last chance and sorts after films that have one. There is no sort «Сначала появляющиеся».

## Person filter

`director=` and `actor=` keep the films with that credit. The value is the role id of the credit (`roleId` in the [Film detail](../api/catalog.md)), not the canonical Person id. The control is «Фильтр» beside a name on a film card and on the Film page, with the accessible name «Показать фильмы программы с <имя>»; the name itself opens the Person page. The control is drawn only for a person who is in the people list of the loaded programme, because the filter knows nobody else. URL, presets and the return target are unchanged.

## Shortlist «Что посмотреть» («Доступно / Скоро»)

Two **disjoint sets of films**, selected by `shortlist=`:

| Value | Label | Films |
| --- | --- | --- |
| `available` (default, not written) | Доступно | Film state `available`; text `Архив · <channel> · до <archive end>` |
| `soon` | Скоро | Film state `soon`; text `Сейчас в эфире · <channel> · …` or `<start> · <channel> · …`, ending with the shared `soonTail` wording («архив появится после …», «архив ожидается около … (по длительности фильма)» or «время появления архива неизвестно») |

- No archive film fills «Скоро», however few candidates there are; an empty group shows an honest empty state that names the other group.
- The five roles (best, last chance, continue, short, rewatch) apply in both groups with one exception: **«последний шанс» exists only for «Доступно»** (it means the archive expires within eight hours), and is never offered for «Скоро».
- The shortlist takes its candidates from the same filtered list as the grid, so the selected period constrains it: with period «Архив» the «Скоро» group is empty, and with «Скоро» the «Доступно» group is empty. It shows no poster and therefore no hourglass; the shared `soonBadge` is only for poster surfaces.

## URL, presets and assistant tool

- `period=soon` and `shortlist=soon` are the written values; defaults (`all`, `available`) are not written.
- **Old values are normalised, never rejected.** `period=future` (the former «Следующие сутки») reads as `soon`; `shortlist=today` (the former «Сегодня») reads as `soon`; `shortlist=now` and any unknown shortlist value read as `available`; an unknown `period` reads as `all`. Saved presets store the query string, so an old preset applies through the same reader, and `presetKey` is canonical: an old preset and the new spelling of the same state are the same preset (the «current» mark follows).
- The assistant tool `filter_watchlist_programme` accepts `period` `all`, `archive`, `soon` and `future` (an alias of `soon`); the state stores `soon`.
- Finds follow the same period names: `period=soon` keeps finds whose state is `soon`.

## Shared sidebar behaviour (AIR-1106)

- **«Просмотрено?»** reads «Все / Да / Нет» (AIR-1203) on the main page, `/films`, a Person page and `/guide`; each page keeps its logic and address values (`viewing=rewatch|new`, `cseen=yes|no`, `status=watched|unmarked`, the guide's `watched` filter).
- **On or off is a switch** (`.f-switch`, `public/filters.js`): «Начатые», «Последний шанс», «Особо жду», «Редкие гости» and «Показывать фильмы без показов» on the main page; «Только Watchlist», «Особо жду», «Начатые» and «Редкие гости» on `/films`; «Особо жду» and «Редкие гости» on `/guide`. «Watchlist» on `/guide` stays three-state («Все / В списке / Не в списке»). «Показы» on `/films` is one segmented control, «Все / Есть в архиве / Скоро» (`carchive`, `csoon`; an address with both reads as «Есть в архиве»).
- **«Сбросить»** is on all three sidebars and carries the number of selected filters, «Сбросить (N)». The search text, period and order are not counted; the two ends of a year range are one filter. On `/films` and `/guide` it is disabled with nothing selected; on the main page it stays enabled while the address still carries any filter, search, period or order. On `/guide` it clears the four filters and keeps the channel. The collapsed sidebar on a phone says «выбрано: N».

## «Моя оценка» (own rating range)

The sidebar field under «Шанс 4.0+» (AIR-585, AIR-1106) filters by the stored Letterboxd rating, not by the forecast, with the ranges of `/films`: **Любая** (default, no constraint; films without a rating stay), **4 и выше**, **3–3,5**, **до 2,5**, **Без оценки** (`rating=4|3|low|none`; «Любая» is not written). A rating is read through the same identity resolution as «Просмотрено?» (`filmEnrichmentItem`) and validated like the «МОЯ ОЦЕНКА» badge (`ratingValue`: 0.5 to 5 in half steps). A known rating matches its range even when Personal coverage is partial. An unknown, missing or invalid rating, and two stored ratings that disagree, match no range. «Без оценки» keeps only a Film known to be watched and known to have no rating, so partial coverage does not pass it. Choosing «Нет» clears the rating, and choosing a rating clears «Нет»; an address that carries both is the ordinary empty state.

**Old links and scenarios.** `rating=3.5` and `rating=4.5` keep the «or above» rule and show as one more selected segment («3.5+», «4.5+»), gone once another value is chosen. `rating=4` means the same as before.

The ranges are disabled until the ratings load, and a restored choice shows «Загружаем оценки и прогнозы…» instead of «Таких фильмов не найдено». Finds hold no rated film, so any rating choice leaves that section empty. Presets keep `rating` (`3.5`, `4`, `4.5`, `3`, `low`, `none`). The browser tool `filter_watchlist_programme` takes `myRating` (`null`, `"4"`, `"3"`, `"low"`, `"none"`); it replaced `minActualRating`.

## «Особо жду»

The switch «Особо жду» after «Последний шанс» (AIR-1051, [ADR 0285](../../adr/0285-anticipated-films-are-a-separate-owner-preference.md) decision 6), URL `anticipated=1` (any other value reads as off and is not written). It combines with every other filter and period by AND and narrows the programme cards, the shortlist, the Finds, and so the period counters, the result count and the facet counts. **It adds no Films**: a subscribed Film outside the main-page set is managed on its Film page. It does not apply to «Весь каталог».

- A card matches through its typed ids (Letterboxd id and a proven `tmdb_<n>`) against the list of `GET /api/anticipated`, held by `public/anticipated.js`.
- **The Finds page is cut before its limit.** `GET /api/catalog/available?anticipated=1` reads the active subscriptions and keeps only their movie `tmdb_<n>` shows in the page statement, so a subscribed find below the first page is not lost. When the list cannot be read the route answers `503 anticipated_unavailable`; an empty list is an empty page. `GET /api/enrichment/view` does not apply it.
- **Limit of the path without D1.** The cut before the limit exists only where the Finds page is read from D1 (the published D1 authority). The other path ignores `anticipated=1` on the server, so the browser narrows only the returned page and a subscribed find outside it is not shown.
- If the filtered Finds read fails after an earlier one, the page says the Finds list may be incomplete.
- While the list is loading or unavailable, no film matches, the period counters show «—», and the page says the list is loading or could not be read: never all films and never «Таких фильмов не найдено». With the list read and nothing matching, the empty state says the filter covers only Films already on the main page.
- The list is read again when the tab becomes visible and after each bell write; with the filter on, the grid and the Finds follow.
- «Программа» (`/guide`) has its own «Особо жду» switch (third sidebar filter) ([ADR 0285](../../adr/0285-anticipated-films-are-a-separate-owner-preference.md) amendment 1), `anticipated=1` in its own address, not shared with the main page; a «Программа» scenario keeps it. The browser narrows the window index by `filmId`; the API is unchanged. Loading and unavailable are said as such, with no counters.
- It is kept by filter presets, «Сбросить» turns it off, and the mobile filter summary counts it.

## «Списки» (main page only)

The sidebar group «Списки» (AIR-1263, [Collections](collections.md)) selects any number of collections, URL `collection=<collectionId>` (repeated). Several are **OR**; none is no restriction. It combines with every other filter and period by AND and narrows the programme cards (Watchlist), the shortlist, the Finds, the counters and the facet counts. It adds no Films: a member outside the main-page set is not listed. It does not apply to «Весь каталог», and «Программа» has no such filter. The group is shown only while there is a collection, or one is selected.

- A card matches through its ids against the typed ids of the selection (`GET /api/collections/selection`, canonical `film.id`, Letterboxd id, `tmdb_<n>`), so members, exclusions and removed Films are the domain's own [composition](collections.md#composition).
- **The Finds page is cut before its limit** by canonical `film.id`: `GET /api/catalog/available?collection=…` adds the condition to the page statement, together with «Редкие гости». An unreadable membership answers `503 collections_unavailable`. As for «Особо жду», the path without the published D1 authority ignores the parameter and the browser narrows the returned page.
- **Counts.** Each chip shows the number of distinct Films of the current Home selection in that list: the programme cards of the selected period under all other filters, plus every eligible Find before the card limit and franchise rule. The group's own choice is left out, as for countries. Lists are ordered by count, then name; an unchosen list with a proven zero is hidden; a chosen one stays. The chips carry no check mark.
- The Finds for the counts come from `GET /api/catalog/available?…&facet=collections`: the current filters without `collection`, cut to the members of any collection, in pages of 80 Films (`capped`, then `facetOffset=next`), so the counts are taken before any limit. If it needs more than 10 pages, fails or belongs to another programme run, or any other input is unread, no numbers are shown and no list is hidden.
- While the selection is loading or unreadable, nothing matches, the counters show «—» and the page says why. A selected collection that was deleted stays in the group as «Удалённый список» so it can be unchecked.
- It is kept by «Сценарии» and by the remembered filters of the main page; «Сбросить» clears it.

## «Редкие гости»

`rare=1` of `GET /api/catalog/available` and `GET /api/catalog/search` keeps Films whose [airing rarity](../api/catalog.md#airing-rarity-air-1272) is `rare`, in the statement that selects the page, before its limit, and combines with every other filter by AND. It changes no availability, prediction floor, Watchlist membership or watched exclusion. It is refused, never empty, while the projection is not reliable.

On the main page it is the switch «Редкие гости» after «Особо жду» (AIR-1273), URL `rare=1`, kept by «Сценарии», cleared by «Сбросить», combined with every other filter by AND. The browser narrows programme cards, the shortlist and the counters by `rarity.status`; the Finds are also cut on the server. The switch is hidden while no answer carries `rarity`, unless it is already on; then the page says the filter is unavailable, with no counters, and does not read it as an empty result. 
On `/films` it is the switch «Редкие гости» after «Начатые», URL `crare=1`, request `rare=true&showing=true`: exactly the Films that carry the tag there, rare and with a current or upcoming show, selected by the search read before its limit. It is offered once a card answer carries `rarity`; a refusal reads as the filter being unavailable, never as an empty list. A partly read programme shows the usual partial-programme line.

On «Программа» it is the same switch after «Особо жду», URL `rare=1`, remembered like it, and selects the shows of `rare` Films. The index carries the answer for every Film of the window, so counts, channels and paging see the narrowed list. The switch is offered while the index answers rarity; with the filter on and no answer the page says it is unavailable.

## «Сценарии» on the pages (AIR-1106)

`public/scenarios.js` (`Scenarios.mount(root, {page, getQuery, apply, isCurrent})`) is the one block of the main page, «Фильмы», «Программа» and «Люди»: list, save, rename, update, delete, confirmations and the «current» mark. All views share one read of the document and one `ETag`, so a write on one page is not a conflict on the next; a `412` reads the list again and replays nothing. At the limit the block says that the 30 scenarios are counted over all pages, however few the page lists.

| Page | A scenario holds | Applying it |
| --- | --- | --- |
| Main | The main page's address state | Replaces the address state in the current history entry |
| «Фильмы» | The catalog filters only | Sets every filter; the search text and the order stay |
| «Люди» | Role, the two switches and «Показы» | Sets every filter; the search text and the order stay |
| «Программа» | The three filters and the selected channel | Sets controls, address, `localStorage` and the history entry together and starts the view at now. A channel the server does not know keeps the current one, and the block says so; a known channel without a show is selected |

## Saved filter presets: API and storage contract

A preset is a named, normalized filter query of one page. One document `{schemaVersion:1, presets:[{id,name,schemaVersion:1,query,createdAt,updatedAt}]}` holds at most 30 presets in creation order; `id` is a UUID, `name` is 1 to 80 characters without control characters, `query` is the normalized URL query (at most 4000 characters; unknown keys and values are dropped on write and on read, but an unknown `page` is invalid). Implementation: `src/filter-presets.js` (route, validation, normalization), `src/filter-presets-d1.js` (D1 storage). Tests: `tests/filter-presets.mjs` (R2 path), `tests/filter-presets-d1.mjs` (D1 path, import, activation), `tests/filter-preset-ui.mjs`. UI: `public/scenarios.js`.

**Page scope (AIR-1106).** The `page` key inside `query` says which page a preset belongs to; the limit of 30 is shared by the pages of one document (the collection pages have their own, below). The API returns every preset, and each page lists only its own.

| `page` | Kept keys and values |
| --- | --- |
| absent (main page) | The main page's URL keys, including `collection` (repeated, sorted), `period` `archive`/`soon` (old `future`), `shortlist` `soon` (old `today`) and `rating` `3.5`/`4`/`4.5`/`3`/`low`/`none` |
| `guide` («Программа») | `watchlist` and `watched` (`yes`/`no`; absent is «Все»), `anticipated=1`, `rare=1`, `channel` (one channel id, at most 100 characters, no control characters) |
| `people` («Люди») | `role` (`actor`/`director`/`both`), `watched=1`, `watchlist=1` and one of `archive=1`, `soon=1`, `programme=1`. The search text `q` and the order are not kept |
| `films` («Фильмы») | `cwatch`, `canticipated`, `cstarted`, `carchive`, `csoon`, `crare` (`1`), `cgenre` (a catalog genre), `cyfrom`, `cyto` (1900 to 2099), `cseen` (`yes`/`no`), `crate` (`4`/`3`/`low`/`none`). The search text `q` and the order `csort` are not kept |

**Collection scenarios are a second document (AIR-1262).** The [collection pages](../api/collections.md#collection-page) keep one set for all collections at `/api/ui/collection-presets` (`GET`, `POST`, `PATCH /:id`, `DELETE /:id`, the contract below) in the R2 object `ui/collection-presets.json`, with its own ETag and limit of 30, independent of `filter_preset_authority`. It is a small owner preference document; a D1 home would need a migration. `query` must start from `page=collection`; `/api/ui/filter-presets` refuses that page. Every release refuses the whole shared document on a page it does not know, so this keeps a plain code rollback safe: older code never reads the object.

| `page` | Kept keys and values |
| --- | --- |
| `collection` (a [collection page](../api/collections.md#collection-page), one set for all collections) | `watched=no\|yes`, `programme=archive\|soon`, `watchlist=1`, `started=1`, `anticipated=1`, `release=released\|unreleased`, `rating=4\|3\|low\|none`, `prediction=3.5\|4\|4.5`, `genre`, `year`, `country`. The source and the order are not kept |

Code older than AIR-1137 refuses `page=people` on write and reads a document holding it as unreadable, so a rollback needs those scenarios deleted first. Code older than AIR-1263 does not know `collection`: after such a rollback it drops the list filter from main-page scenarios when it reads them, and a later save stores them without it (accepted; re-select the lists after rolling forward).

Code older than AIR-1106 ignores `page`: it drops the keys it does not know on read, and its next preset write stores them that way.

| Method and path | Result |
| --- | --- |
| `GET /api/ui/filter-presets` | `200` with the document and a quoted `ETag`. Never writes. |
| `POST /api/ui/filter-presets` | `201` with the new document. |
| `PATCH /api/ui/filter-presets/:id` | `200`; `name`, `query` or both; nothing to update is `400`. |
| `DELETE /api/ui/filter-presets/:id` | `200` with the remaining document. |

There is no `PUT`. Every write needs `If-Match`: absent is `428`, a token that is not the current one is `412` with the current document and `ETag` in the answer (the client refreshes and retries), a cross-origin write is `403`, a malformed id is `404`, invalid input is `400` and writes nothing. An unreadable stored document is `500` on reads and writes alike.

**Revision token.** The empty state of a store that holds no document is `"none"`. In R2 the token is the object's ETag. In D1 it is `"d1:<generation>"` (`"none"` only at generation 0), and every committed write adds one. The two spellings are never interchangeable: after the switch a stale R2 token is `412`, so a client re-reads and never updates through an old token. Two writers that start from one token cannot both commit; the second gets `412`.

**Authority.** One marker row (`filter_preset_authority`, schema v28) decides where the document lives, per request:

| Marker state | Behavior |
| --- | --- |
| The database proves it is pre-migration (tables absent and `schema_contract` below version 28) | R2 object `ui/filter-presets.json` serves, exactly as before schema v28. |
| `mode r2`, writes `open` | R2 serves; no D1 preset row is read or written. |
| `mode r2`, writes `held` | R2 serves reads; every write is `503` (the import fence). |
| `mode d1`, writes `open` | D1 rows serve; R2 is never read or written for presets. |
| `mode d1`, writes `held` | D1 rows serve reads; every write is `503`. |
| Binding missing, database without `schema_contract`, version 28 without the tables, tables present but marker unreadable or unknown, or a storage error | `503`. The route never falls back to R2. Only the explicit local stand-in `FILTER_PRESETS_DB_OPTIONAL=standin` (tests, never production) runs without a database. |

A D1 read takes the marker, the rows and the marker again and retries once on disagreement; rows of another generation are never served. A request on the R2 branch re-reads the marker right before its R2 write and answers `503` when writes are held; a write admitted earlier is stopped by the operator's fence write on the R2 object: the stored bytes plus one trailing newline, because R2 ETags are content-derived and identical bytes would not rotate the ETag (its conditional PUT then fails). A database binding that points at a different but valid database below version 28 is not detected by the marker; the runbook requires a binding identity check before every cutover. A write whose reply is lost is reported as success only when the stored rows are exactly its own document. A D1 write is one batch: a compare-and-swap of the marker generation, a fence statement that aborts the whole batch when that update changed nothing, then the rows are replaced. An empty D1 table is never evidence that R2 holds no presets: the switch happens only through the documented import with a parity proof ([runbook](../../runbooks/filter-presets-cutover.md)). Code rollback does not move data: presets written in D1 are not in R2.

## Not in this contract

Poster hourglass and the film page show layout ([ADR 0114](../../adr/0114-film-availability-lifecycle.md) follow-ups), sorting by appearance time, any change of the discovery window, hot processing or retention.
