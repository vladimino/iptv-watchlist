# AIR-935 Main catalog search: local QA, 15 December 2026

Scope: the dark Main consumer of `GET /api/catalog/search` ([AIR-935](https://trello.com/c/QjnkoWUB), [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md)). Everything here ran against a local fixture server that served `public/` with `CONSUMER` replaced by `true` in the served copy only. No production request, no Worker flag, no migration, no screenshot was made or kept.

## Automated

- `tests/catalog-search-ui.mjs` (core suite): dark-switch and markup assertions, pure contract, controller over fake DOM and fake fetch, and `public/app.js` wired with the consumer off (nothing created, no request) and on.
- Regression: every test that reads `public/app.js`, `index.html`, `styles.css` or `build.mjs` passes, including `sort-default` (AIR-626: `index.html` has no "relevance") and `film-search-reader` (no permalink while dark).

## Visual and accessibility (Chromium, 1280 and 390 px)

- Switch «Моя программа» / «Весь каталог» is visible only with the consumer on; targets 32 px desktop, 40 px mobile; focus ring is visible from the keyboard.
- Catalog mode hides the programme grid, scopes and programme-only filters; two columns on desktop, one on mobile; no horizontal overflow.
- Browse 25 per page, «Показать ещё» appends and moves focus to the first new card; relevance and alphabetical order; relevance is disabled without text.
- Verdicts: absent, conflict (not chosen for the user), found by id; failures: 503 shows "unavailable, not zero results" with retry, 400 shows the limit and no retry, no automatic retry.
- Empty pages with a cursor: one request plus three sequential continuations, then «Продолжить поиск».
- Card opens `/film/film%3A<id>`; Back returns to the same catalog query. Consumer off: grid unchanged, switch hidden. Programme API down: catalog still works.
- One defect found and fixed: `.search-scopes{display:flex}` overrode `hidden` in catalog mode.
