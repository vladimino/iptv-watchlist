# ADR 0285: «Особо жду» is a minimal owner preference keyed by `film.id`, and viewing consumption is derived at read time

**Status:** Accepted  
**Original decision date:** 2026-12-23  
**Recorded at:** 2026-12-23  
**Approval source:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2027#issuecomment-7998864314) (2026-12-23; option as recorded at `908f059d`)  
**Amendment 1:** Accepted 2026-12-23 (AIR-1067); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2067#issuecomment-8008977149); see [Amendment 1](#amendment-1-2026-12-23-the-bell-and-the-filter-are-also-on-программа)  
**Amendment 2:** Accepted 2026-12-23 (AIR-1066); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2073#issuecomment-8009989816); see [Amendment 2](#amendment-2-2026-12-23-a-bell-click-that-changes-the-subscription-publishes-an-event)  
**Note 2026-12-28:** decision 2's manual-mark rule and decision 4 no longer have a writer: the manual watched mark is removed ([ADR 0032 amendment](0032-owner-watched-mark-by-tmdb-identity.md#amendment-2026-12-28-the-manual-mark-is-removed)).  
**Amendment 4:** Accepted 2026-12-24 (AIR-1044); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2126#issuecomment-8032089513); see [Amendment 4](#amendment-4-2026-12-24-no-bell-on-the-программа-cards)  
**Related work:** [AIR-1011](https://trello.com/c/w37bpych); [AIR-1012](https://trello.com/c/FnrrjF0f) (reads the contract defined here); [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) (viewing and fact authority)  
**Supersedes:** None. Amended on 2026-12-23 by the [Film page amendment](#amendment-3-2026-12-23-the-film-page-controls-are-icons) (Film page presentation of the bell and the «Начал просмотр» control only).  
**Superseded by:** None

Nothing in this record is implemented, deployed or activated.

## Context

The owner wants to mark single Films as «Особо жду» with a bell on film cards and on the Film page. It applies to any canonical Film: outside the Watchlist, without showings, or already watched (then it means "I want to watch it again"). It is independent of the Watchlist in both directions and of predictions, survives a Film leaving the programme or the Watchlist, can be removed by hand, and is synced across devices. AIR-1012 will later read it; it must not get its own definition of "active".

Product Owner decisions recorded in the card work of 23 December 2026, which this record does not reopen:

1. A viewing dated the same Europe/Madrid day as the subscription does not remove it. The Diary removes it only through a viewing first observed after the subscription began, with a watched date strictly after the subscription's Madrid date. Historical ratings and watched facts, export or history imports, late matching of old records and rating-only changes never remove it. Subscribing again starts a new epoch that old facts cannot consume; repeating "on" keeps the current epoch.
2. The manual «просмотрено» mark (`POST /api/catalog/watched` with `watched: true`) made after subscribing removes it, although it has no date. Imports are not the manual mark.
3. The main-page filter only narrows what the page already shows. It adds no Films.
4. The bell is on programme cards, Finds cards and the Film page, and nowhere else.
5. All subscriptions can be listed now, by a filter «Особо жду» in the `/films` catalog.
6. A consumed subscription stays off, also if the owner later deletes or re-dates that entry on Letterboxd; the owner subscribes again by hand.

Facts checked in the code at the time:

- `public/app.js`: programme cards (`card`), Finds cards (`findsCard`, with «Смотрел») and the Film page actions (`#film-screen-actions`, with «Начал просмотр») are the existing control places. Card ids are programme ids (a Letterboxd id or `tmdb_<n>`), not `film.id`.
- The live Diary writer is `writeHistory` in `src/personal-stage-b-route.js`. `applyDiaryViewings` in `src/personal-diary.js` has no caller outside that module. `writeHistory` keeps `first_observed_at` across updates of a row and deletes rows absent from the new document.
- `recordOwnerWatchedMark` (`src/letterboxd-facts.js`) writes nothing when the effective watched value is already `true`, so no stored fact records that the owner pressed the mark again. A later observation may also replace the fact's `source`.
- `mergeFilms` (`src/canonical-mutations.js`) moves no `personal_*` rows.
- The Diary merge (`src/letterboxd-diary.js`) never removes a stored viewing, and a known viewing id with another date is a conflict that changes nothing. Deleting or re-dating an entry on Letterboxd therefore does not reach stored viewings.

## Decision

### 1. Relation

One new relational table, delivered by a later migration whose number this record does not assign:

```sql
CREATE TABLE film_anticipation (
 film_id TEXT PRIMARY KEY REFERENCES film(id),
 subscribed_at TEXT NOT NULL CHECK (length(subscribed_at) = 24),
 subscribed_on TEXT NOT NULL CHECK (length(subscribed_on) = 10)
) STRICT;
```

One row is one Film's subscription. `subscribed_at` is the epoch (UTC, milliseconds). `subscribed_on` is its Europe/Madrid calendar date, fixed at write time because SQL cannot derive it across daylight-saving changes. There is no state column, history, revision or queue. The table owns the owner's intent only and is no authority for any viewing fact. No new producer, scheduled job, Event, notification or Letterboxd write exists.

### 2. The one "active subscription" predicate

```sql
SELECT a.film_id, a.subscribed_at, a.subscribed_on FROM film_anticipation a
WHERE NOT EXISTS (SELECT 1 FROM personal_viewing v
 WHERE v.film_id = a.film_id AND v.watched_date > a.subscribed_on
   AND julianday(v.first_observed_at) > julianday(a.subscribed_at))
```

It lives in one server module; the HTTP read, the write, the merge rule and AIR-1012 use it and no consumer restates it. The existing index `personal_viewing_film_date` serves the subquery. `julianday` is required because `first_observed_at` may be stored with or without milliseconds. A viewing without a watched date never matches. Ratings, watched facts and their imports are not read.

A consumed row is inert: it is not deleted by any read or by the Diary writer. It is replaced by the next "on" and deleted by "off" or by the manual mark.

### 3. API

`GET /api/anticipated` (and `HEAD`), `Cache-Control: no-store`:

```json
{"contract":"anticipated/1","items":[{"filmId":"<film.id>","ids":["<lid>","tmdb_603"],"subscribedAt":"2026-12-23T09:00:00.000Z","subscribedOn":"2026-12-23"}]}
```

`items` holds active subscriptions only. `ids` are the Film's trusted, non-conflicting external ids in the typed card grammar, so a card matches without a second request. The list is one bounded statement over the owner's rows. It reads and never writes. An unreadable or absent table or Diary domain answers `503 {"code":"anticipated_unavailable"}`, never an empty list.

`POST /api/anticipated` with exactly `{"id":"<typed film id>","anticipated":true|false}`, same-origin `Origin`, JSON, under the existing degraded-copy write fence:

- `id` uses the existing typed grammar (`tmdb_<n>`, `tmdb_tv:<n>`, Letterboxd id, `film:<id>`) and is resolved by the existing identity read; a redirect is followed to the survivor. No title is read.
- Not a canonical Film: `409 film_not_in_catalog`. Unreadable identity or store: `503`. Nothing is written.
- `true`: one statement inserts a row, or replaces it only when it is not active. An active row keeps its epoch.
- `false`: deletes the row. No row is success.
- The answer is `{"filmId","anticipated","subscribedAt"}` read back after the write (`subscribedAt` is null when off).

Writes are idempotent set-state; concurrent devices, and a "on" racing a manual mark, resolve in D1 commit order. Where the evidence is ambiguous (same day, no watched date, unstored viewing), the subscription is kept.

### 4. Manual watched mark

After `watched: true` the subscription of that Film is deleted:

- When the mark writes the watched fact, the delete is a statement of the **same D1 batch**. The fact writer needs an explicit companion-statement parameter; the existing guard list is for assertions and is not reused for effects.
- When the effective value is already `true` (nothing to write), the delete is the only statement.
- When the mark is refused or fails, or the effective value stays `false`, nothing is deleted.

`watched: false` does not restore a subscription; the owner presses the bell again. A client retry of a mark whose answer was lost repeats the delete, also if the owner subscribed again in between; this narrow case is accepted.

The delete is explicit and not derived from `personal_fact`, because of the two facts above (no write when already watched; the source can be replaced).

### 5. Canonical identity: redirect, merge, split

- Rows are keyed by `film.id`. Reads never follow titles or external ids to another Film.
- `mergeFilms` moves the row to the survivor in the same batch, before the retired Film is deleted (the foreign key would otherwise refuse the merge). One side only: move it. Both: keep the active one; if both are active, keep the **later** epoch, so no older viewing consumes it. Both consumed: drop the retired row. The merge tolerates an absent table.
- Existing gap, not solved here: `mergeFilms` does not move `personal_viewing` or other personal rows, and their foreign keys refuse deleting a Film that has them until the audited personal reassignment has run. After reassignment the predicate sees the moved viewings.
- There is no Film split operation. Undoing a wrong merge is manual; the subscription stays on the survivor.

### 6. UI

> **Amended 2026-12-23:** on the Film page the labelled controls, the «Особо жду с <date>» line and the worded reason described below are replaced by the [amendment](#amendment-3-2026-12-23-the-film-page-controls-are-icons). The text below is the original decision.

Controls: one bell toggle, the same component on programme cards, Finds cards and the Film page. `aria-pressed`; tooltip «Особо жду» when off and «Особо жду с <date>. Нажми, чтобы убрать» when on. While the list is loading or unavailable, or on a saved copy, it is disabled and says why. It never shows "off" for an unknown list. The list cannot tell whether an unsubscribed card resolves to a canonical Film, so that bell is enabled; a `409 film_not_in_catalog` answer then disables it with «Фильм ещё не в каталоге».

Desktop:

```text
ФИЛЬТРЫ                  | Все показы 24  Архив 18  Скоро 9
[ ] Только начатые       | 2 фильма · 3 показа             [Для меня v]
[ ] Последний шанс       | +------------------------------------+
[x] Особо жду            | | 4.3 прогноз                        |
Просмотр  Новые ... Любые| | [poster] Название (Letterboxd)     |
                         | |          Original · 1999 · 136 мин |
                         | | показы: архив / скоро              |
                         | | [eye]  [bell: on]                  |
                         | +------------------------------------+
                         | Находки
                         | | NEW Название ...  [Смотрел] [bell] |
```

Mobile (filters stay behind the existing button):

```text
[Найти фильм                    ]
[Фильтры · Особо жду            v]
Все показы 24 | Архив 18 | Скоро 9
+------------------------------+
| 4.3 прогноз                  |
| [poster] Название            |
|          1999 · 136 мин      |
| показы ...                   |
| [eye]              [bell on] |
+------------------------------+
```

Film page (both widths; on mobile the actions wrap):

```text
ФИЛЬМ
[poster]  Название
          Original · 1999 · 136 мин · жанры
          [Letterboxd] [eye Начал просмотр] [bell Особо жду]
          Особо жду с 23.12.2026          <- only when active
```

The Film page is where a subscribed Film outside the main-page set is managed: it shows the pressed bell and the date, also for a watched Film with no showings.

Catalog list (`/films`): a checkbox «Особо жду» under the search field lists every active subscription, whether or not the Film is on the main page. Rows carry no bell; removing one means opening the Film.

```text
ФИЛЬМЫ
[Найти фильм                          ]
[x] Особо жду        Порядок [По названию v]
  Название · 1999                         ->
  Другое название · 2024                  ->
                 [Показать ещё]
```

The page address keeps it as `canticipated=1` (beside `csort`), so Back and reload restore it; it is not a programme filter and not part of presets. It is the filter `anticipated=true` of `GET /api/catalog/search` (`film-search/1`, [ADR 0243](0243-canonical-film-search-and-read-contract.md)): combined with `q` and the other filters by AND, using the predicate of decision 2. It behaves like the existing `watchlist` filter, and the orders and their defaults of ADR 0243 decision 4 are unchanged: browse and alphabetical order plan from the owner's rows as the candidate set within the existing set bound (above it, the existing walk applies), and relevance keeps its term-index traversal and filters each row, so a page may be short or empty with a continuation, which the client already follows. The client learns to show a refused facet (`unavailable` in the answer) as unavailable, not as an empty result. As for other filters, an exact typed-id verdict item is not removed ([ADR 0243](0243-canonical-film-search-and-read-contract.md)); its row is not presented as subscribed. When the preference cannot be read, the reader answers its typed `unavailable` facet refusal and the page says so; it never shows the unfiltered or an empty catalog as the answer. An empty result without a query says that nothing is subscribed yet.

Filter: a checkbox «Особо жду» after «Последний шанс», URL `anticipated=1`. It combines with every other filter and period by AND, applies to programme cards, the shortlist and Finds, and therefore to the period counters, the result count and the facet counts. It is part of `APP_QUERY_KEYS`, URL read and write, the filter state key, reset, the mobile filter summary and `normalizePresetQuery` in `src/filter-presets.js`, so presets keep it. It adds no Films and does not apply to «Весь каталог», which has its own filter below. With the filter on and the list unavailable, the page says the list could not be read; it does not show all Films or "nothing found". An honest empty result says that the filter covers only Films already on the main page. It is not on the future «Программа» page.

The list is read on page load, on return to a visible tab and after each write. A failed write restores the previous state and shows a retry message.

### 7. Viewing and rewatch behaviour

| After subscribing | Active? |
| --- | --- |
| Diary viewing dated a later Madrid day, first observed afterwards | no |
| Diary viewing dated the same day or earlier, whenever observed | yes |
| Already-stored viewing updated (rating, rewatch flag) | unchanged |
| Rating change, watched fact from a scan, export or history import | yes |
| Manual «просмотрено», first time or repeated | no |
| Unmark | stays removed |

An already watched Film behaves the same: only new evidence after the epoch consumes it.

Known limits:

- An old viewing logged on Letterboxd with today's default date, or deleted and logged again, looks new and consumes the subscription.
- A viewing the feed never delivers leaves the bell on: it left the window of about ten entries, or it is a TV item, which is not stored ([ADR 0275](0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md)).
- Deleting or re-dating the consuming entry on Letterboxd changes nothing here, so the subscription stays off (owner decision 6). The one path that could make it active again is an audited personal reassignment that moves the stored viewing off the subscribed Film: either the viewing belonged to another Film, or the Film is a duplicate about to be merged, where it reads as active until the merge moves the subscription to the survivor that holds the viewing.
- The bell goes off only when the next Diary read stores the viewing.

## Alternatives considered

- **Reuse `started_mark`.** Keyed by an external card id string, carries an Event payload and publishes Events; reuse would bring a non-canonical key and unwanted side effects.
- **Reuse `watchlist_film`.** Owned by the Letterboxd membership sync; breaks independence.
- **A third `personal_fact` kind.** Needs a change of its kind and source constraints and drags preference state into observation ordering, floors and history; it would mix intent with viewing authority.
- **Filter presets or an R2 document.** Whole-document state with no `film.id` relation or indexed access.
- **Delete the row in the Diary writer.** Couples `writeHistory` and every future viewing writer (imports, reassignment) to the preference. Rejected in favour of derived consumption; a consumed subscription staying off needs no delete, because stored viewings are not removed by Letterboxd edits.
- **Derive the manual mark from `personal_fact`.** Unreliable, see Context.
- **Do nothing / use the Letterboxd Watchlist.** Does not meet the independence and rewatch requirements.

## Consequences

One small table, one read and write route pair and one merge rule. Consumption needs no background work. A subscribed Film outside the main-page set is not visible under the main filter (owner decision 3); it is listed by the catalog filter and managed on its Film page. The catalog reader gains one filter. The bell is not added to shortlist cards, catalog result rows, Person page rows or similar-Film cards (owner decision 4).

## Failure and rollback

- Code deployed before the migration is applied: reads and writes answer `503`, controls are disabled, the manual mark and merges work as before.
- D1 failure: typed unavailable; a failed write changes nothing.
- Code rollback: the table stays, unread. The older `normalizePresetQuery` drops `anticipated=1`, and a preset written by the older code loses it. A merge run by older code is refused by the foreign key if the retired Film has a row; it does not lose the row.
- The migration is additive. Its apply needs its own owner operation approval under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Test matrix

| Area | Cases |
| --- | --- |
| Predicate | earlier, same-day and later dates; observed before and after the epoch; both timestamp formats; no date; Madrid midnight and both DST changes |
| Writes | repeat on keeps epoch; on after consumed starts a new one; off with no row; redirect; non-canonical Film; wrong Origin; mirror header |
| Independence | Watchlist add and removal; no showings; watched Film; no prediction; ratings and imports leave it |
| Manual mark | saved (one batch, injected failure changes neither); already watched; older; refused; unmark |
| Diary | through the real feed merge and `writeHistory`: insert, update, a re-dated and a deleted entry leave the subscription off |
| Catalog list | refused facet shown as unavailable; relevance with short pages and continuation; above the set bound; outside the main-page set listed; consumed and removed absent; with `q`, pagination and cursor mismatch; unavailable is not empty; indexed query plan |
| Merge | one side, both active, one consumed, both consumed, absent table |
| Reads | GET and HEAD pass `tests/get-write-audit.mjs`; absent table and failed read are `503`; indexed query plan |
| UI | toggle on all three places stays in sync; disabled states; failed write; filter with each period, Finds and counters; URL, history and preset round trip; desktop and mobile visual QA |

## Atomic implementation plan

1. Migration file (number assigned by the owner), server module with the predicate and writes, merge rule, unit tests. Inert without the table.
2. HTTP routes and the manual-mark delete, with the GET write audit and reference docs.
3. UI bell on cards, Finds and Film page.
4. Filter, URL and preset support, visual QA.
5. The `/films` filter and the `anticipated` filter of the catalog search, including the client's handling of a refused facet, with its contract and reference docs.
6. Owner-approved schema apply, then acceptance on real use, including one Diary-driven removal (`Верификация`).

Steps 1 and 2 may be one pull request; the merge rule ships no later than the first writer.

## Amendment 1 (2026-12-23): the bell and the filter are also on «Программа»

**Status:** Accepted 2026-12-23. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2067#issuecomment-8008977149). Card: [AIR-1067](https://trello.com/c/z9ZA1u8G).

Decision: the «Особо жду» bell is on programme cards, Finds cards, the Film page **and the Film cards of the «Программа» section** (`/guide`, [ADR 0284](0284-programme-section-choose-films-by-tv-channel.md)), and nowhere else. **«Программа» also has the «Особо жду» filter.**

- The bell replaces the list of places in Product Owner decision 4, in the first sentence of decision 6 and in the last sentence of «Consequences». It uses the same toggle, states, API and synchronization as the other places (`public/anticipated.js`). A card whose Film facts could not be read draws no bell.
- The filter replaces the sentence of decision 6 «It is not on the future «Программа» page». It only narrows the shows the section already has, by `film.id`, together with the chosen channel; it adds no Films and no show. The channel counters and the feed follow it. It is kept in the address as `anticipated=1` beside `channel`, so reload, Back and a change of channel keep it. It is not part of filter presets, and the main-page filter is separate.
- While the list is loading or unavailable the filtered section says so and shows no counters; it never shows all shows or «nothing found» instead. An empty result says that no known show is of an «Особо жду» Film.
- The bell is still not added to shortlist cards, catalog result rows, Person page rows or similar-Film cards.
- No change to the relation, predicate, API, manual mark, merge rule or schema.

## Recovery and migration boundary

No data is moved or backfilled; the table starts empty. This record authorizes no migration apply, production write, flag or manual run.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2027#issuecomment-7998864314
- **Implementation:** none
- **Dated verification:** not recorded
- **Uncertainty:** code reading only; no production state was read

## Follow-ups

AIR-1012 reads the predicate of decision 2.

## Amendment 2 (2026-12-23): a bell click that changes the subscription publishes an Event

**Status:** Accepted 2026-12-23. **Selected option:** the change and its Event are one D1 batch; keeping the bell independent of Events with deferred delivery is rejected. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2073#issuecomment-8009989816). Card: [AIR-1066](https://trello.com/c/na6ViUTp).

**Change.** It replaces «no Event» in decision 1 for the bell only. The table, the predicate, the API shape, the manual mark, the merge rule and the Diary rule are unchanged; there is no new table, column or migration.

**Behaviour.** A `POST /api/anticipated` that changes the active state publishes one [Event](0240-events-are-d1-owned-relational-facts.md): `anticipated` («Подписался на уведомления про …») or `unanticipated` («Отменил подписку на уведомления про …»), in the filter «Watchlist и просмотр», with one Film reference under the current canonical title, linked to the Film page. A request that changes nothing publishes nothing, including «off» on a consumed row and a retry after a lost reply. Subscribing again after consumption is a change. The Diary consumption, the manual watched mark and a merge publish nothing.

**Delivery guarantee (selected).** The subscription statement is the checked witness of the publisher's one batch (ADR 0240 decision 2 (a)): the change and its Event are both committed or neither is. Nothing can be owed, so there is no witness column, outbox or [owed census](../reference/domain/events.md) carrier. **Cost:** while Events cannot be written (marker or schema unreadable, or not `d1`), a click that would change the subscription answers `503 anticipated_unavailable`; before this amendment the bell did not depend on Events. The type's contract therefore states this coupling.

**Rejected alternative.** Keep the bell independent and keep a durable witness of each click until its Event is visible, as Started does. It needs a new table and a migration (a row of `film_anticipation` cannot hold it: «off» deletes the row), a delivery and repair path and a census carrier.

**Film relationship.** The reference carries no `event_ref.film_id`: its foreign key would refuse deleting a merged Film, while decision 5 moves the subscription. The canonical id is stored in the Event details (`filmId`).

## Amendment 3 (2026-12-23): the Film page controls are icons

**Status:** Accepted.  
**Decision date:** 2026-12-23 (Europe/Madrid).  
**Approval source:** [Product Owner acceptance of the amendment](https://github.com/vladimino/iptv-watchlist/pull/2082#issuecomment-8011202653).  
**Selected option:** icon-only controls with no text line on the Film page.

**Decision, as amended, for the Film page only.**

- «Особо жду» and «Начал просмотр» are icon-only controls. Each keeps its accessible name and tooltip.
- The subscription date and the reason a control is unavailable live in its hover tooltip and accessible name. There is no visible date or reason line.
- A failed or refused press shows a floating hint at the icon that dismisses itself, announced through a polite live region, without moving the layout. A press on a dimmed control shows its reason the same way.

**Accepted trade-off.** On touch devices, which have no hover, the subscription date is not visible on the Film page.

**What does not change.** The preference, its relation and API, the toggle states, programme and Finds cards, the catalog list and the filter.

## Amendment 4 (2026-12-24): no bell on the «Программа» cards

**Status:** Accepted 2026-12-24. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2126#issuecomment-8032089513). Card: [AIR-1044](https://trello.com/c/UWepTRcF).

Product Owner decision: the «Программа» cards have no «Особо жду» bell, because a show there is already in the programme and the bell is for waiting until a catalog Film appears in it. This replaces that part of Amendment 1. The «Особо жду» filter of «Программа», the bell on programme cards, Finds cards and the Film page, the relation, predicate, API and schema are unchanged.
