# AIR-808 S3.3: the complete fenced merge batch with the search index maintenance (6 December 2026)

Scope: offline measurement of `mergeFilms` (`src/canonical-mutations.js`) on the sqlite3-CLI D1 stand-in over the full migration chain, migration 0060 applied to the local copy only. No production read or write, no schema apply, no Worker or R2 access. The measurement is the fixture of `tests/film-search-index-merge-writer.mjs` section 10 and is a measured budget of that fixed fixture, not a production prediction.

Fixture (the actual one of section 10): both Films carry 40 accumulated aliases of about 80 characters; each has already absorbed 6 earlier merges (a redirect closure of 6 retired ids on each side, their preserved names accumulated as merged aliases); the survivor has 5 owner entries; the retired Film has an owner conflict of 3 candidates plus 3 owner entries on its own closure (6 `merged_owner_candidate` contributions are preserved). One `mergeFilms` call, the complete captured batch through `measureStatements`.

| Quantity | Measured |
| --- | --- |
| Statements in the complete merge batch | 138 |
| SQL text bytes (sum) | 52 291 |
| Bound-value bytes (sum) | 65 134 |
| Largest single SQL statement | 5 113 bytes |
| Largest bound-parameter list | 100 (the provider limit; the set-wise proof statements are chunked to stay at it) |

Provider limits (100 bound parameters, 100 000 SQL bytes per statement, 2 000 000 bytes per string and per row) hold for every statement. The count is below the repository whole-set reference (950 statements, 1 000 000 bytes) for this fixture.

What the batch contains, in order: the owner-evidence proof of both closures (before the first mutation, because the merge rewrites `film_redirect`), the merge's own mutations, the preserved retired names (`merged_title`, `merged_owner_candidate`) with their row-size guard after the alias copy, the retired Film's index rows before its Film delete, and the survivor's replacement unit before the two revision bumps. The merge's own statements are still bounded by `MUTATION_STATEMENT_CAP`; the index and proof statements ride outside the cap, as for the S3.2 writers.

Limits of the evidence: one fixture, local stand-in timing is not reported, and the heaviest real Films are unknown. The activation obligation of `docs/reference/domain/film-search.md` (measure the complete batch against the real distribution before maintenance is enabled, i.e. before the dark gate of `src/film-search-index-writer.js` is removed) is unchanged and applies to merges as well.
