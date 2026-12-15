# AIR-935 Main catalog search: local QA, 15 December 2026

Scope: the dark Main consumer of `GET /api/catalog/search` ([AIR-935](https://trello.com/c/QjnkoWUB), [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md)). Everything here ran against a local fixture server that served `public/` with `CONSUMER` replaced by `true` in the served copy only. No production request, no Worker flag, no migration, no screenshot was made or kept.

## Automated

- `tests/catalog-search-ui.mjs` (core suite): dark-switch and markup assertions, pure contract, controller over fake DOM and fake fetch, and `public/app.js` wired with the consumer off (nothing created, no request) and on.
- `tests/catalog-search-consumer-contract.mjs` (core suite): the **real** contract. Search pages come from the real `filmSearchResponse` over a full-migration-chain D1 stand-in with the derived term index written by the real row builder; detail answers from the real `filmDetailVerdict`. It proves: a Film outside the Watchlist with no shows is a result; the card link equals the detail route's canonical permalink and the same current title; original-title and alias searches find the same Film and say how they matched; typed ids go through the real identity read; the app keeps `/film/film%3A<id>` after a successful found read, moves a redirected Film in place to the surviving `film.id` route with `replaceState`, leaves the legacy Letterboxd-to-`tmdb_<n>` canonicalisation unchanged, resolves a reloaded permalink, and leaves modified clicks to the browser.
- Request identity (review P1.1): `tests/catalog-search-ui.mjs` case 2.11 releases old answers (empty with cursor, non-empty, 409, 503) inside the debounce window and while More is pending, and proves nothing is painted, continued or restarted, More/Retry of the old query are dead, a sort change is a new identity, and the stale restart is bounded per user action.
- Regression: every test that reads `public/app.js`, `index.html`, `styles.css` or `build.mjs` passes, including `sort-default` (AIR-626: `index.html` has no "relevance") and `film-search-reader` (no permalink while dark).

## Visual and accessibility (Chromium, 1280 and 390 px)

- Switch «Моя программа» / «Весь каталог» is visible only with the consumer on; targets 32 px desktop, 40 px mobile; focus ring is visible from the keyboard.
- Catalog mode hides the programme grid, scopes and programme-only filters; two columns on desktop, one on mobile; no horizontal overflow.
- Browse 25 per page, «Показать ещё» appends and moves focus to the first new card; relevance and alphabetical order; relevance is disabled without text.
- Verdicts: absent, conflict (not chosen for the user), found by id; failures: 503 shows "unavailable, not zero results" with retry, 400 shows the limit and no retry, no automatic retry.
- Empty pages with a cursor: one request plus three sequential continuations, then «Продолжить поиск».
- Card opens `/film/film%3A<id>`; Back returns to the same catalog query. Consumer off: grid unchanged, switch hidden. Programme API down: catalog still works.
- Rendered QA is measured, not pictured: computed layout (card and column widths, no horizontal overflow), accessible-name tree, focus ring and target sizes are asserted by script. No screenshot was made or kept: the repository rule forbids creating or attaching them, so reviewable image attachments are left to the owner's decision.
- One defect found and fixed: `.search-scopes{display:flex}` overrode `hidden` in catalog mode.
- Delta review (Film screen and cold programme), Chromium at 1280 and 390 px: the Film screen opened from the catalog and by a direct permalink show the identical sidebar (desktop: 15 live filter blocks; mobile: filter toggle), the catalog presentation rules apply to the home screen only (`html:not(.film-screen):not(.events-screen)`). Back restores the catalog view with the same query, order and 15 results, focus returns to the opened card, and no new search request is sent. With the programme read failing from a cold start, editing q, changing the order and opening a Film gives the return target `/?catalog=1&csort=alphabetical&q=…` (only those keys, no programme filter), and Back restores the same query and order. The surface now writes `q` itself while open, so this does not depend on the programme becoming ready.
