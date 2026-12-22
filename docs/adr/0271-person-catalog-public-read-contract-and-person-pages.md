# ADR 0271: A «Персоналии» catalog and permanent role-neutral Person pages over the shared canonical Person readers, computed counters, and typed unknown states

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-22, from `main` `50de2ab6`  
**Approval source:** none yet; the Product Owner decision is pending  
**Related work:** [AIR-1001](https://trello.com/c/4kZccJ4o) (P1, this record); AIR-997 to AIR-1000 (P2 to P5); [AIR-982](https://trello.com/c/vgbkePXK) (shared index and reader). Builds on [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [ADR 0242](0242-native-person-key-is-role-neutral-identity.md), [ADR 0243](0243-canonical-film-search-and-read-contract.md) and [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md)  
**Supersedes:** None  
**Superseded by:** None  
**Amends (only if Accepted):** ADR 0236 decision 8, only its "no new pages" clause for portraits. **Extends:** ADR 0270, which keeps a public Person page out of its scope

## Context

Canonical Persons (ADR 0236) are visible only as names on a film card, where a click filters the programme. ADR 0270 gives Admin a search and detail over the shared reader but explicitly excludes a public page. The owner needs a catalog of every admitted Person and a permanent page per Person. Nothing here says what runs in production.

## Decision

### 1. Population, routes and navigation

- The catalog holds **every admitted Person**: the ADR 0270 searchable collection (at least one member record, not a redirect source). Films, programme membership and a portrait are not conditions.
- Routes: `/people` (catalog) and `/person/<personId>` (role-neutral page). The main navigation gets «Персоналии». All routes stay behind the existing Access protection.
- Catalog state is in the URL: `q`, `role`, `watched=1`, `watchlist=1`, `programme=1`, `sort`, `dir`. Detail state: `role`, `status`, `watchlist=1`, `programme=1`, `order`. Filter changes use `replaceState`; opening a Person or a Film uses `pushState`. Back restores the loaded pages and scroll from memory; a reload or deep link loads the first page of the same URL state. Cursors are never in the URL.
- A retired Person id resolves through `person_redirect`: the API answers `redirected` with the survivor, the document answers a temporary redirect (`302`, because an exact merge undo may restore the id) and the client replaces the URL. `absent` is a `404` document; `unavailable` is a `200` shell that says so. Unknown is never absence.
- Film to Person: every named, confirmed credit on a film card and on the Film page links to the Person page. The programme filter by person remains as a **separate** control next to the name («Фильтр», accessible name «Показать фильмы программы с …»), with the existing filter URL, presets and return target. A name is never used to guess an identity: a credit without a canonical Person id is plain text.

### 2. Catalog

- **Search** is the ADR 0270 search (same index, reader, matching and relevance/alphabetical orders). No second index, no scan fallback. Unbuilt index is a typed `503` «поиск недоступен»; name browse depends on the same index.
- **Filters.** `role`: `actor`, `director`, `both` (has at least one actor **and** one director credit, in any films). Presence filters `watched`, `watchlist`, `programme` each mean "at least one film of this Person, in **any** role, has the fact"; different filters may be satisfied by different films. All groups combine with AND, and the role filter is independent of presence.
- **Sorts.** `name` (default without `q`; А-Я or reverse), `films`, `watched` (both descending by default, ties by name then id). `relevance` is the default with `q`. People without a usable name are last in every name order and shown as «Имя неизвестно».
- **Counters** on a card: films (distinct canonical films, all roles) and watched films (watched known true or a rating known). Counters describe the Person and do not change with filters.
- **Order of operations:** filters and sort are applied to the whole matching set **before** `LIMIT` (default 25, maximum 50). Keyset cursor bound to the query, filter and sort digest; a live keyset, not a snapshot: after a data change an item may move, so the client de-duplicates by Person id. A cursor of another query or a changed membership is a typed `stale_cursor` and restarts the list.
- **Total.** An exact total is returned with the first page of a non-text query. A text query has no total.
- **Count sort with `q`** works only over a complete candidate set within the reader's set bound; a broader query answers a typed `sort_unavailable` (reason `query_too_broad`) and the UI offers the name order. It never sorts a partial set.

### 3. Person detail and filmography

- Header: Russian-first name, original name, roles, portrait with attribution when the license requires it, counters. No biography, dates, favourites or external filmography.
- Filmography is **complete and reverse**: one row per canonical Film with all of the Person's roles; years new to old by default, reversible; films without a year are last in both directions under «Год неизвестен». Filters `role`, `status` (watched or not watched), `watchlist`, `programme`, combined with AND before `LIMIT`; pagination reaches every film, with no hidden cap. "Not watched" includes only films known not to be watched; unknown is neither.
- Row: canonical title, year, poster, roles, watched mark, actual rating, prediction shown separately through the existing prediction reader and its freshness rule, Watchlist mark, «В текущей программе» mark, link to the Film page. Shows are listed only on the Film page.
- **Current programme** means on air, upcoming, or still available in the archive, by the same lifecycle as Film pages (`filmAvailability` over the pinned published generation).

### 4. Portrait card

One shared component for the catalog, the detail header and the Film page People block: a fixed 2:3 box with the effective primary portrait of ADR 0236 decision 8. «Нет фото» is shown for missing, loading, load error and unusable (unsupported license), with the same geometry and no layout shift. No external search, and a missing portrait never hides a Person. A GET makes no provider call.

### 5. Film page People block

Separate blocks for director and actors, each with one of: `loading`, `ready`, `partial` (named people shown, «Ещё N без имени» when some are unnamed, or a note when the list is incomplete), `empty` («Актёры пока неизвестны», «Режиссёр пока неизвестен»), `unavailable` («Сведения о людях недоступны»). A blank name is never rendered: no bare commas, empty cards, empty links or `undefined`. The first 10 actors are shown, with «Показать всех (N)». The empty-credit defect (`creditLinks` in `public/app.js` joins blank names) is fixed in P5.

### 6. Unknown semantics

A count that cannot be read is `null` («нет данных»), never `0`; a known zero is `0`. A presence filter or count sort whose authority cannot be read is a typed refusal of **that** request, never an empty list. When programme coverage is incomplete, the programme filter and mark say «программа: данные неполные»; absence of a mark is not proof of absence.

### 7. Read and API composition

| Read | Content |
| --- | --- |
| `GET /api/catalog/persons` | Catalog page: items, counters, portrait, `next`, `total`, typed states |
| `GET /api/catalog/person/<id>` | Verdict (`found`, `redirected`, `absent`, `unavailable`, `invalid`), header, counters |
| `GET /api/catalog/person/<id>/filmography` | One filtered, year-ordered page of hydrated rows |
| Film detail read | The People block gets bounded bulk Person summaries (at most 100 ids per call) inside the existing Film read; no request per person |

- All reads are GET/HEAD with no writes (ADR 0107), join the `tests/get-write-audit.mjs` corpus, and make no provider call.
- One reader per fact: Person search and S7 reader (extended with the year order and the filters, not copied), canonical Film titles, personal facts, prediction facade, Watchlist authority, published EPG by-film reader.
- **Bounds.** No request reads more than: one pass over the credit index for a count sort or one pass over the credits of the films in each presence filter; per returned Person only its own credits; a Person detail reads only that Person's credits; no scan of Film or programme documents. The catalog uses the set of the most selective presence filter as its driver.
- **No new persisted counter, projection, table, index or migration.** Counters and filters are computed. The [offline feasibility measurement](../evidence/film-person/air-1001-person-catalog-query-feasibility-2026-12-22.md) puts the worst measured request (film-count sort over all 116.6k credit rows) at about 405k rows read. A persisted count may be proposed only with live evidence that a catalog read exceeds 1 s at p95, as an amendment of this record with an owner for its consistency.

### 8. Delivery split and the AIR-982 boundary

| Part | Scope |
| --- | --- |
| AIR-982 (not this record) | Person term and sort index, its writers, backfill, readiness, shared search and Admin |
| P2, AIR-997 | The reads above and their typed states, redirect and cursor behaviour, filtered year-ordered filmography, bulk summaries, read audit, bounds tests |
| P3, AIR-998 | `/people` UI, URL state, Back/Forward, states, the shared Person card |
| P4, AIR-999 | `/person/<id>` UI and document statuses |
| P5, AIR-1000 | Navigation entry, Film card and Film page links, separate filter control, People block, blank-name fix |

P2 starts on inert code but user acceptance needs, verified live: the applied and ready Person index (AIR-982), a canonical Person authority, film-keyed personal facts for watched filters and counts, the prediction route that serves `film.id`, and a film-keyed programme binding. Where one is not available the request answers its typed state; it never substitutes another store. No part of this record activates any of them.

### 9. Product defaults pending owner confirmation

1. Presence filters and counts cover all roles; the role filter is independent; groups combine with AND.
2. "Current programme" is on air, upcoming or still in the archive.
3. The catalog includes every admitted Person, default name order А-Я, unnamed last as «Имя неизвестно».
4. The Film page shows the first 10 actors with «Показать всех».

## Alternatives considered

| Alternative | Decision |
| --- | --- |
| Persisted per-Person film and watched counters | Rejected now: computable within the measured bounds; adds writers in every credit and personal-fact path |
| Build the catalog from the programme snapshot | Rejected: excludes people outside the programme (the ADR 0270 finding) |
| A second public search index or reader | Rejected: two sources of matching truth |
| Make the name click keep filtering, add a link icon | Rejected: the card scope makes the name the Person link and keeps filtering as an explicit action |
| Offset pagination | Rejected: cost grows with the page and shifts under change |

## Consequences

The catalog answers without new state, at a read cost that grows linearly with credits. Count sorts are the most expensive reads. A name click on a film card changes meaning. Catalog completeness and some filters depend on domains whose activation is separate.

## Recovery and migration boundary

No schema or data change. Every part ships behind ordinary code delivery and can be reverted by reverting code; the old film-card filter action is preserved as its own control, so nothing is lost.

## Evidence

### Original decision

Pending.

### Implementation

None.

### Dated verification

[Offline query feasibility, 2026-12-22](../evidence/film-person/air-1001-person-catalog-query-feasibility-2026-12-22.md).

### Uncertainty

Live D1 latency, production distributions (credits per Person, watched and programme volumes) and the live state of every dependency in decision 8 are not proven.

## Follow-ups

On acceptance, add "Amended by ADR 0271" cross-references to ADR 0236 (portrait pages) and a note to ADR 0270.
