# ADR 0271: A «Персоналии» catalog and permanent role-neutral Person pages over the shared canonical Person readers, computed counters, and typed unknown states

**Status:** Accepted  
**Original decision date:** 2026-12-22 (Product Owner, Europe/Madrid). Selected option: **the record as written**, accepted at design HEAD `eca2946843e5648f12b16b147d2646ee3067b2dc`, including the narrow amendment of ADR 0236 decision 8  
**Recorded at:** 2026-12-22, from `main` `50de2ab6`  
**Approval source:** [Product Owner decision recorded by the Controller, 2026-12-22](https://github.com/vladimino/iptv-watchlist/pull/1872#issuecomment-7941082549)  
**Amendment:** 2026-12-22, how the programme set is read and when it is complete (section 7 Bounds, Uncertainty; see "Amendment 2026-12-22"). Status remains **Accepted**; the original approval above is unchanged.  
**Amendment approval source:** [Product Owner decision recorded by the Delivery Controller, 2026-12-22](https://github.com/vladimino/iptv-watchlist/pull/1923#issuecomment-7964423870)  
**Amendment:** 2026-12-23, the default catalog order without text is the watched count, most first (decision 2, Sorts; see "Amendment 2026-12-23"). Status remains **Accepted**.  
**Amendment 2026-12-23 approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2004#issuecomment-7995072663)  
**Amendment:** 2026-12-23, the main navigation and the name of the section (see "Amendment 2026-12-23: main navigation"). Status remains **Accepted**.  
**Navigation amendment approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2016#issuecomment-7996441433)  
**Amendment:** 2026-12-24, the Film page cast (section 5 and decision 4; see "Amendment 2026-12-24: Film page cast"). Status remains **Accepted**.  
**Cast amendment approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2143#issuecomment-8034881746)  
**Amendment (Proposed):** 2026-12-24, the catalog programme filter is split into «Есть в архиве» and «Скоро» (decisions 1 and 2; see "Proposed amendment 2026-12-24: catalog archive and soon filters"). The record itself stays **Accepted**.  
**Catalog window amendment approval source:** [Approval source](TBD)  
**Related work:** [AIR-1001](https://trello.com/c/4kZccJ4o) (P1, this record); AIR-997 to AIR-1000 (P2 to P5); [AIR-982](https://trello.com/c/vgbkePXK) (shared index and reader). Builds on [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [ADR 0242](0242-native-person-key-is-role-neutral-identity.md), [ADR 0243](0243-canonical-film-search-and-read-contract.md) and [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md)  
**Supersedes:** None  
**Superseded by:** None  
**Amends:** ADR 0236 decision 8, only its "no new pages" clause for portraits. **Extends:** ADR 0270, which keeps a public Person page out of its scope

## Context

The Product Owner decided on 22 December 2026 (decision 9) and accepted the record as a whole the same day.

Canonical Persons (ADR 0236) are visible only as names on a film card, where a click filters the programme. ADR 0270 gives Admin a search and detail over the shared reader but explicitly excludes a public page. The owner needs a catalog of every admitted Person and a permanent page per Person. Nothing here says what runs in production.

## Decision

### 1. Population, routes and navigation

- The catalog and its search hold **every admitted Person with a usable name**: the ADR 0270 searchable collection (at least one member record, not a redirect source) without the Persons the index marks `unnamed` (no preferred and no original name). Unnamed Persons are **hidden**: no card, no search result (also not by identifier) and no share of any `total`. Films, programme membership and a portrait are not conditions. Admin search (ADR 0270) is unchanged. P2 must show that `unnamed` and the reader's display-name rule agree.
- Routes: `/people` (catalog) and `/person/<personId>` (role-neutral page). The id is one percent-encoded path segment (a role-neutral record id such as `person:actor/<n>` contains `/`), decoded once, as in the Admin Person routes; the same applies to the API paths. The main navigation gets «Персоналии». All routes stay behind the existing Access protection.
- Catalog state is in the URL: `q`, `role`, `watched=1`, `watchlist=1`, `programme=1`, `sort`, `dir`. Detail state: `role`, `status`, `watchlist=1`, `programme=1`, `order`. Filter changes use `replaceState`; opening a Person or a Film uses `pushState`. Back restores the loaded pages and scroll from memory; a reload or deep link loads the first page of the same URL state. Cursors are never in the URL.
- A retired Person id resolves through `person_redirect`: the API answers `redirected` with the survivor, the document answers a temporary redirect (`302`, because an exact merge undo may restore the id) and the client replaces the URL. `absent` is a `404` document; `unavailable` is a `200` shell that says so. Unknown is never absence.
- A direct link or redirect to an unnamed Person still answers `found` and shows its page under the heading «Имя неизвестно» with the portrait placeholder, counters and filmography: the Person exists, so it is not reported absent. No catalog, search or credit link leads there.
- Film to Person: every named, confirmed credit on a film card and on the Film page links to the Person page. The programme filter by person remains as a **separate** control next to the name («Фильтр», accessible name «Показать фильмы программы с …»), with the existing filter URL, presets and return target. A name is never used to guess an identity: a credit without a canonical Person id is plain text.

### 2. Catalog

- **Search** is the ADR 0270 search (same index, reader, matching and relevance/alphabetical orders). No second index, no scan fallback. Unbuilt index is a typed `503` «поиск недоступен»; name browse depends on the same index.
- **Filters.** `role`: `actor`, `director`, `both` (has at least one actor **and** one director credit, in any films). Presence filters `watched`, `watchlist`, `programme` each mean "at least one film of this Person, in **any** role, has the fact"; different filters may be satisfied by different films. All groups combine with AND, and the role filter is independent: it never narrows which credits the presence filters or counters read.
- **Watched.** A film is watched when its watched fact is `true` **or** it has a stored rating (ADR 0246 §5 `consumed`, presentation only: a rating still never produces a `watched = true` fact). An explicit `false` with a rating therefore counts as watched, and the film page shows both facts. A missing fact is never shown or counted as "unwatched".
- **Sorts.** `name` (default without `q`; А-Я or reverse), `films`, `watched` (both descending by default, ties by name then id; `watched` includes Persons with zero). `relevance` is the default with `q`.
- **Counters** on a card: films (distinct canonical films, all roles) and watched films (as defined above). Counters describe the Person and do not change with filters. Under ADR 0246 coverage, `partial` or `conflict` films count only when a stored fact already proves them watched (a conflicting value never reaches the fact), so the watched counter is therefore a lower bound by definition (no separate label or coverage field on a card); when the personal authority cannot be read it is `null`.
- **Order of operations:** filters and sort are applied to the whole matching set **before** `LIMIT` (default 25, maximum 50). The keyset cursor is bound to the query, filter and sort digest and to the Person authority generation, with the errors of `person-search/1`: `400 invalid_cursor` (malformed), `400 cursor_mismatch` (another query, filter or sort), `409 stale_cursor` (the authority generation moved); the last restarts the list. It is a live keyset, not a snapshot: after a data change an item may move, so the client de-duplicates by Person id.
- **Text search with filters** keeps the reader's work bound (`workBound` raw driver rows per request): filters drop candidates inside the traversal, so a page may be short or empty and still carry `next`. The UI continues from `next` and says nothing was found only when `next` is absent. Browse without `q` returns full pages.
- **Total.** An exact total of the named, matching Persons is returned with the first page of a non-text query. A text query has no total.
- **Count sort with `q`** works only over a complete candidate set within the reader's set bound; a broader query answers a typed `sort_unavailable` (reason `query_too_broad`) and the UI offers the name order. It never sorts a partial set.

### 3. Person detail and filmography

- Header: Russian-first name, original name, roles, portrait with attribution when the license requires it, counters. No biography, dates, favourites or external filmography.
- Filmography is **complete and reverse**: one row per canonical Film with all of the Person's roles; years new to old by default, reversible; films without a year are last in both directions under «Год неизвестен». Filters `role`, `status` (`watched`, or `unmarked`: «без отметки о просмотре», every film not watched in the sense of decision 2, including unknown, partial and conflict coverage), `watchlist`, `programme`, combined with AND before `LIMIT`; pagination reaches every film, with no hidden cap. Its cursor keeps the existing filmography errors (`person_cursor_invalid`, and `person_cursor_stale` when the Person's membership changed).
- Row: canonical title, year, poster, roles, watched mark (with a coverage note when coverage is not `complete`), actual rating, prediction shown separately through the existing prediction reader and its freshness rule, Watchlist mark, «Архив» or «Скоро» mark, link to the Film page. Shows are listed only on the Film page.
- **Current programme** is exactly the «Все показы» set of [programme filters](../reference/domain/programme-filters.md): films in ADR 0114 state `available` («Архив») or `soon` («Скоро»), over all channels. The state comes only from `filmAvailability` (`src/domain/film-availability.js`), including its effective-end rule; no SQL copy of it. For the filter to apply before `LIMIT`, the Worker first reads the whole pinned window through the existing `readAvailabilityWindow` (`src/availability-reader.js`), takes the films in those two states, and drives the person query or filmography with that id set.

### 4. Portrait card

One shared component for the catalog, the detail header and the Film page People block: a fixed 2:3 box with the effective primary portrait of ADR 0236 decision 8. «Нет фото» is shown for missing, loading, load error and unusable (unsupported license), with the same geometry and no layout shift. No external search, and a missing portrait never hides a Person. A GET makes no provider call.

### 5. Film page People block

A Film page whose id passes `acceptsTypedDetail` already reads `GET /api/catalog/film-id/<segment>` before it shows a film, also when a loaded programme, Watchlist or Finds row then overlays the answer. That read's `sections.credits` is extended (decision 7); there is no second request, and programme and Watchlist payloads do not grow. All three overlays must take the credits and their state from the detail answer, not from the row (today they keep the row's credits and discard it). Separate blocks for director and actors, each with one of: `loading`, `ready`, `partial`, `empty` («Актёры пока неизвестны», «Режиссёр пока неизвестен»), `unavailable` («Сведения о людях недоступны»). **All** actors are shown: no ten-item cap and no «Показать всех». The only bound is the existing canonical read of 200 credits per role (`CAST_CAP`). `partial` means: «Ещё N без имени» when credits within that read lack a name, and «Показаны не все участники», with no number, when the read reports the list partial. A blank name is never rendered: no bare commas, empty cards, empty links or `undefined`.

Failures:

- The detail read itself is not `found` or `redirected`: the page shows its existing page-level state (loading, not found, retired, conflict, unavailable or error with retry) and no People block, as today.
- The film is found but the credits section is not `resolved`: names already on the overlaid row are shown as plain text, without links or portraits, with «Список может быть неполным»; without such names the block is `unavailable`.
- The person authority is not canonical: the section keeps the names it reads today, without Person links or portraits.
- An id that fails `acceptsTypedDetail` makes no detail read: the page shows the loaded row if there is one, its names as plain text with «Список может быть неполным» (`unavailable` without names), and otherwise the existing not-found state.

The bare-commas defect is fixed in P5 (AIR-1000). `creditLinks` in `public/app.js` joins whatever names it receives, while the canonical projection (`projectCastRows`) already drops empty ones; the producer of the blank names is not traced, and AIR-1000 starts by tracing it.

### 6. Unknown semantics

A count that cannot be read is `null` («нет данных»), never `0`; a known zero is `0`. A presence filter or count sort whose authority cannot be read is a typed refusal of **that** request, never an empty list. When programme coverage is incomplete (including a truncated window), the programme filter and mark say «программа: данные неполные»; absence of a mark is not proof of absence.

### 7. Read and API composition

| Read | Content |
| --- | --- |
| `GET /api/catalog/persons` | Catalog page: items, counters, portrait, `next`, `total`, typed states |
| `GET /api/catalog/person/<id>` | Verdict (`found`, `redirected`, `absent`, `unavailable`, `invalid`), header, counters |
| `GET /api/catalog/person/<id>/filmography` | One filtered, year-ordered page of hydrated rows |
| `GET /api/catalog/film-id/<segment>` (existing) | `sections.credits` is extended, additively within `film-detail/1`. In canonical person authority it is read through the shared bounded canonical credit selection (the one behind the embedded cast, at most 200 per role), not the uncapped `film_person_credit` rows it reads today: per credit the role, canonical `personId` (link), the role id the programme filter uses, name, original name and portrait, plus the unnamed count and a partial flag. Portraits are read in internal chunks of 100; no request per person. Verdicts and statuses are unchanged: `found`/`redirected` 200, `absent` 404, `retired` 410, `conflict`/`unverified`/`cycle` 409, `invalid` 400, `unavailable` 503 |

- All reads are GET/HEAD with no writes (ADR 0107), join the `tests/get-write-audit.mjs` corpus, and make no provider call.
- One reader per fact: Person search and S7 reader (extended with the year order and the filters, not copied), canonical Film titles, personal facts, prediction facade, Watchlist authority, the availability window and by-film readers.
- **Bounds.** Credit work is bounded by one pass over the credit index for a count sort, or one pass over the credits of the films in each presence filter, plus the sort index for the total. For each returned or candidate Person, counters and role or presence probes read only that Person's credits; a Person detail reads only that Person's credits; no scan of Film or programme documents. The programme set is read by `readAvailabilityWindow` as one D1 batch over the pinned run, at most 40,000 rows per statement; above that the filter is unavailable. It is `complete` only when the run is marked replayed and no window row is unattached or refused and no run row is reference-less. *Amended 2026-12-22; see the Amendment.*
- **No new persisted counter, projection, table, index or migration.** Counters and filters are computed. In the [offline feasibility measurement](../evidence/film-person/air-1001-person-catalog-query-feasibility-2026-12-22.md) the costliest measured first page (watched-count sort plus total) reads about 488k rows. The measurement does not include the identity resolution of the availability reader, hydration or text search. A persisted count may be proposed only with live evidence that a catalog read exceeds 1 s at p95, as an amendment of this record with an owner for its consistency.

### 8. Delivery split and the AIR-982 boundary

| Part | Scope |
| --- | --- |
| AIR-982 (not this record) | Person term and sort index, its writers, backfill, readiness, shared search and Admin |
| P2, AIR-997 | The reads above and their typed states, redirect and cursor behaviour, filtered year-ordered filmography, the extended credits section of the Film detail read, read audit, bounds tests |
| P3, AIR-998 | `/people` UI, URL state, Back/Forward, states, the shared Person card |
| P4, AIR-999 | `/person/<id>` UI and document statuses |
| P5, AIR-1000 | Navigation entry, Film card and Film page links, separate filter control, People block over the Film detail read, its overlays and states, blank-name fix |

P2 starts on inert code but user acceptance needs, verified live: the applied and ready Person index (AIR-982), a canonical Person authority, film-keyed personal facts for watched filters and counts, the prediction route that serves `film.id`, and a film-keyed programme binding. Where one is not available the request answers its typed state; it never substitutes another store. No part of this record activates any of them.

### 9. Product Owner decisions, 22 December 2026

1. Presence filters and counters cover all roles; role is an independent filter.
2. "Current programme" is the existing definition of [programme filters](../reference/domain/programme-filters.md): «Архив» and «Скоро», neither restated nor widened.
3. People without a usable name are hidden from the catalog and search.
4. The Film page shows all actors, without a ten-item cap; the existing per-role read bound applies.
5. The bare-commas fix stays in AIR-1000.

## Amendment 2026-12-24: Film page cast

**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2143#issuecomment-8034881746). **Decision:** Product Owner, in chat on 24 December 2026 («Принять»).

- The actors block shows the first ten; the rest are behind «Показать ещё N», where N is the number still folded. They come from the answer already read, with no second request. The 200-per-role read bound is unchanged.
- «Ещё N без имени» is not shown. «Показаны не все участники» still says that a read is partial. A blank name is still never rendered.
- This replaces, for the Film page only, the "all actors, no ten-item cap, no «Показать всех»" and «Ещё N без имени» clauses of section 5 and decision 4.

## Proposed amendment 2026-12-24: catalog archive and soon filters

**Status:** Proposed. **Approval source:** [Approval source](TBD). **Work:** AIR-1137.

**Question for the Product Owner:** may the `/people` catalog filter «Есть в архиве» and «Скоро» separately, instead of only «Архив и Скоро» together?

- `GET /api/catalog/persons` and the `/people` URL gain `archive=1` and `soon=1`. Each is a presence filter of decision 2 over one of the two `filmAvailability` states, the same meaning as the «Фильмы» catalog: `archive` is `available`, `soon` is `soon` (a Film that is available and also airs later is `available` only). Given both, a Person needs both, possibly through different Films.
- `programme=1` stays and keeps its meaning (either state), so old links and cursors work. The screen offers «Показы: Все / Есть в архиве / Скоро»; an old `programme=1` address shows no segment and a short note.
- Unchanged: the one window read, typed `incomplete` and `unavailable`, no new state, and the Person page filmography (`programme=1` only).

## Alternatives considered

| Alternative | Decision |
| --- | --- |
| Persisted per-Person film and watched counters | Rejected now: computable within the measured bounds; adds writers in every credit and personal-fact path |
| Build the catalog from the programme snapshot | Rejected: excludes people outside the programme (the ADR 0270 finding) |
| A second public search index or reader | Rejected: two sources of matching truth |
| Make the name click keep filtering, add a link icon | Rejected: the card scope makes the name the Person link and keeps filtering as an explicit action |
| Treat a missing watched fact as unwatched, or filter only known `false` | Rejected: the first claims what is not proven, the second is nearly empty (only an owner mark writes `false`) |
| Offset pagination | Rejected: cost grows with the page and shifts under change |

## Consequences

The catalog answers without new state, at a read cost that grows linearly with credits. Count sorts are the most expensive reads. A name click on a film card changes meaning. Catalog completeness and some filters depend on domains whose activation is separate.

## Recovery and migration boundary

No schema or data change. Every part ships behind ordinary code delivery and can be reverted by reverting code; the old film-card filter action is preserved as its own control, so nothing is lost.

## Evidence

### Original decision

[Owner decision, 2026-12-22](https://github.com/vladimino/iptv-watchlist/pull/1872#issuecomment-7941082549).

### Implementation

None.

### Dated verification

[Offline query feasibility, 2026-12-22](../evidence/film-person/air-1001-person-catalog-query-feasibility-2026-12-22.md).

### Uncertainty

Live D1 latency, production distributions (credits per Person, watched and programme volumes) and the live state of every dependency in decision 8 are not proven. Whether `readAvailabilityWindow` serves a whole production window within its row cap and statement budget was not measured when this record was written. P2 measured it: it does not, so this record is amended rather than the definition copied (*Amendment 2026-12-22*). The live latency of the amended read is not proven.

## Follow-ups

ADR 0236 and ADR 0270 carry cross-references to this record.

## Amendment 2026-12-22: the programme set is one batch read, with typed completeness

**Approval source:** [Product Owner decision of 2026-12-22, recorded by the Delivery Controller](https://github.com/vladimino/iptv-watchlist/pull/1923#issuecomment-7964423870): Accepted. **Selected option:** read the whole programme window as one D1 batch; `filmAvailability` and the existing resolver still decide. Together with the amendment of the same date of [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md).

**Why.** On the recorded production window (14,158 rows, 6,453 stored Films) the reader this record relied on stops at its budget of 40 statements, because it captures each stored Film's identity separately. The programme filter would always answer unavailable.

**What changes.**

- *Bounds.* The programme set is read as one D1 batch over the pinned run. The caps of 5,000 rows, 50 rows per Film and the per-Film statement budget no longer apply to it. The one cap is 40,000 rows in any statement of the batch; above it the filter is `unavailable`, never a cut list.
- *Completeness.* The set is `complete` only when all of these hold: the pinned run is marked as having completed its Discovery replay ([ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md)), no window row is unattached or refused, and no row of the run is without a source reference. Otherwise the Films shown are true members and the rest is not proven, so the public `programme.state` is `incomplete`.
- *Consequence accepted with the option.* One refused or unattached row anywhere in the window makes the state `incomplete`, and a run that never completes its replay stays `incomplete`. The ADR 0267 carry-over from the previous run is not applied to this set.

**What does not change.** The definition of the current programme, `filmAvailability` as its only source, the filters, sorts, counters and typed states of this record. No SQL copy of «Архив» or «Скоро».

**Alternatives rejected.** A superset of raw stored ids without the identity check (33,922 instead of 33,581 persons in the mixed test world); a per-Film check of each result (755 statements for the largest person); a limit of 50 Films; hiding the filter for now; leaving it unavailable. Measurements and their limits: [evidence](../evidence/film-person/air-997-programme-window-one-batch-2026-12-22.md).

**Not authorized by this amendment.** No migration, flag, Task or production operation.

## Amendment 2026-12-23: the default order is the watched count

**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2004#issuecomment-7995072663). **Decision:** the Product Owner approved in chat on 23 December 2026 changing the default order of the catalog to the number of watched films, after using that order in production.

**What changes.** In decision 2, *Sorts*: without `q` the default is `watched`, descending, ties by name then id, in the API and on the screen (it was `name`). With `q` the default stays `relevance`. An explicit `sort` wins, and `name` is an explicit choice kept in the URL.

**Consequences.**

- A link without `sort` now opens in the watched order.
- The default is a count order, but it is not a requested one. When the request names no `sort` and no `dir` and the personal authority cannot be read or moves during the read, the list is served in name order, says so (`fallbackSort`), and keeps that order through its cursor. An explicit `sort=watched` and the watched filter keep the typed refusal of decision 6.
- Cost: a count sort reads the whole set. The [offline measurement](../evidence/film-person/air-997-person-catalog-list-cost-2026-12-22.md) gives the first page 425,040 rows and 187 ms of statement time against 61,975 rows and 6 ms by name, at 57,225 named Persons; production holds more, and its latency of this read is not measured. The threshold of decision 7 (a catalog read above 1 s at p95) is unchanged.

**What does not change.** Filters, counters, the other orders, cursors and typed states. No migration, flag or production operation.

## Amendment 2026-12-23: main navigation

**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2016#issuecomment-7996441433). **Decision:** Product Owner, in chat on 23 December 2026.

- The main navigation is exactly «Главная» (`/`), «Фильмы» (`/films`), «Люди» (`/people`), «События» (`/events`), in that order. It replaces "the main navigation gets «Персоналии»" of decision 1.
- The section is named «Люди» wherever it is visible; a single record is «Человек». Routes, API paths and contracts keep their names.
- `/films` is the existing full-catalog browse on its own address, with no new filter, sort or API. The footer events link is removed; «Админка» stays. «Программа» is reserved for AIR-1009. Splitting catalog search off the home page is a separate later card.

