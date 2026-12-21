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

The physical index names, readiness marker and `partial` flag in `src/person-search-index-access.js` are provisional; S1 adapts that file and the test fixture. Sort rule for Persons named only by an original name and the `src_mask` bits are unspecified in the ADR. The programme-membership display fact is omitted (no snapshot read).
