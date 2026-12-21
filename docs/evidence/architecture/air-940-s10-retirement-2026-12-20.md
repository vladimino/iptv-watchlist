# AIR-940: S10 retirement of leftover search/status dual paths

20 December 2026, offline on this card's branch. No production read or write, no flag, no Access or Task change, no migration, no external call. This report is historical and describes only the pinned code. The maintained contracts are [Film search](../../reference/domain/film-search.md), the [catalog API](../../reference/api/catalog.md) and the [admin API](../../reference/api/admin.md#canonical-film-search-and-detail).

## Scope

[ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) slice S10, after owner acceptance of S7/S8/S9 (AIR-935/936/937 Done). Retire:

- private Main and Admin search folds (`normalizeSearch` / `normalizeTitle` / Admin `fold`) into `src/domain/film-search.js`, served as `/film-search.js`;
- the leftover consumer constants `CatalogSearch.CONSUMER` and `ADMIN_CANONICAL_CONSUMER_ENABLED`;
- the Admin `?search=canonical` dual path with leftover snapshot Film search (owner direction after S8/S9 acceptance);
- document-based HTML `/film/<id>` status (`memberTmdbOwners` / membership-first `filmDocumentStatus`).

Retained on purpose: programme browsing, Finds `findsTitleKey`, queues pinned snapshot (`AdminQuery.searchFilms`), EPG `memberTmdbOwners`, `catalogAvailable` / `catalogLidTmdb`, AIR-649/651, AIR-819, R2/D1 history, legacy URL compatibility.

## Method and results

Offline inventory `tests/film-search-s10-retirement.mjs` plus rewired consumer tests. No second Latin NFD fold in `public/app.js` or `src/domain/admin-query.js`. HTML document status is `FilmDetailRoute.filmDetailVerdict.htmlStatus`; a missing scoped route fails closed as HTML 200. Live wired `/film/<id>` status equals that verdict on the AIR-879 fixture (`tests/film-detail-route.mjs`). Admin catalogue is canonical unless a quality queue is chosen; leftover `search=canonical` bookmarks are ignored and no longer written. `GET /api/admin/films?q=` without a quality queue is refused (`invalid_query`) before the snapshot load; queue listing and queue-scoped snapshot search stay. Identity-group title search uses `GET /api/admin/film-search`. Independent review of HEAD `230d8391` required this leftover HTTP path, the identity-verdict wording of “Unknown is never absence”, and current-state headings that no longer call live search dark.

## Limits

Offline only. No production D1 write, no live observation of the deployed Worker, no visual QA of production. Rollback is a full PR revert.

## Documentation

Contracts and the activation runbook updated in the same commit. ADR 0243 is not rewritten.
