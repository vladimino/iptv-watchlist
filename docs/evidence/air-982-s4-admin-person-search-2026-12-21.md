# AIR-982 S4: Admin Person search, detail and filmography (offline)

[AIR-982](https://trello.com/c/vgbkePXK) · 21 December 2026 · L0, offline. No production read or write.

## Delivered

`person-search/1` reader, `admin-person-detail/1`, `admin-person-filmography/1` and the routes `/api/admin/person-search`, `/api/admin/person-id/<segment>[/filmography]` ([admin.md](../reference/api/admin.md)). Film reader and routes are untouched.

## Checks (offline, migration chain, sqlite D1 stand-in)

| Test | Covers |
| --- | --- |
| `tests/person-search-reader.mjs` | relevance tiers, one result per human, typed id/key verdicts, ambiguous without leaked ids, cursor completeness and bounded work, stale-hit rule, unbuilt index (`person_search_index_unbuilt`, no programme fallback), legacy mode, held marker |
| `tests/person-search-index-seam.mjs` | SELECT-only seam, EXPLAIN uses SEARCH on covering indexes |
| `tests/person-detail-route.mjs` | detail and 8-page filmography with no index installed; redirect, merge and split between pages; zero writes |
| `tests/admin-person-routes.mjs` | routing, no snapshot/R2/network |
| `tests/admin-person-bundle.mjs` | the built Worker bundle |
| `tests/get-write-audit.mjs` | GET zero-write audit with three Person samples |

## Open

The seam (`src/person-search-index-access.js`) and the test fixture use S1's staged schema (`migrations/staged/person-search-index.sql`) and the sort rule of `src/domain/person-search-index.js`; the staged migration is not numbered or applied, so on production the index is absent and Admin answers `person_search_index_unbuilt` until the owner-gated steps (S2, S3 backfill, marker `open`). The fixture's row builder is a test double that mirrors S1's builder shape; it does not import it. The programme-membership display fact is omitted (no snapshot read).
