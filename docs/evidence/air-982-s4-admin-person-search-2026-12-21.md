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
| `tests/person-search-long-names.mjs` | names past the 120-character cut (exact, prefix, crossing substring, non-matching misses), the 20-distinct-word cap, parity of the test builder double with the S1 builder |
| `tests/get-write-audit.mjs` | GET zero-write audit with three Person samples |

## Open

The seam (`src/person-search-index-access.js`) and the fixture use S1's staged schema (`migrations/staged/person-search-index.sql`); it is not numbered or applied, so on production the index is absent and Admin answers `person_search_index_unbuilt` until the owner-gated steps. Deviations from the plain reading of ADR 0270:

1. The Film traversal (relevance phases, alphabetical walk, set plan, FNV-checksummed cursor) is copied and adapted into the Person reader, not extracted, so the Film reader has zero change; helpers `fnv`/`b64` are duplicated.
2. Conflict semantics differ by surface: the detail answers a name/key conflict as HTTP 200 with the Person present; the search item of an input that resolves to nothing is `unknown` (detail: 404 `absent`).
3. Hydration reads are capped at 4000 rows per statement; over it the answer is a typed 503 `person_search_hydration_budget`, never a truncation.
4. The programme-membership display fact is omitted (no snapshot read).
5. The fixture's row builder is a test double that mirrors S1's builder; `tests/person-search-long-names.mjs` asserts term and sort-row parity with `src/domain/person-search-index.js` (imported by that test only).
6. Names at the 120-character cut are verified against the full name read from authority; a gram with no rows is not used as the driver while another has rows. A substring match lying wholly after character 120 of a long name has no gram row and is not found (documented in admin.md); the 20-distinct-word cap behaves as written in the reader header.
