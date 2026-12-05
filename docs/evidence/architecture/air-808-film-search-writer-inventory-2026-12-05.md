# AIR-808: Film search index maintenance seam and writer inventory (S3, first inert slice)

Date: 5 Dec 2026 (UTC), offline. Code inspection at `165efa5` and scratch SQLite through the D1 stand-in. No production read, no D1 or R2 write, no schema apply, no flag, Task or Access change.

## What was established

- **Writers of the index inputs** (48 inventory entries under `src/` and `scripts/`, template-table statements included; the permanent list with counts and dispositions is `tests/film-search-writer-inventory.mjs`): the fenced canonical writers (`mutateFilm`, `writeFilmFacts`, the localization projection write and the localization source writer), `mergeFilms`, the legacy `canonical-repository` (`applyFilm`, `retireFilm`, the localization upsert, the alias copy), the three insert sites of `film-admission`, and the owner whole-set replace of `owner-review-d1`. At this slice 29 sites are pending, 19 are exempt with a stated reason (projection-only reconciler writes, the guarded dimension retirement, the `canonical_identity` attach, the seam's own statement builder, offline scripts, import-fence control tables) and none is covered yet.
- **Module graph constraint.** `src/canonical-read-model.js` (the `resolved()` title responsibility) is not part of the Worker bundle, and `src/localization-sources.js` is bundled after `src/canonical-mutations.js`, which imports `fenced`. A seam called from `commit` of the fenced writers therefore cannot import the title resolution without a cycle. The seam takes the authoritative display title as an input resolved by the caller under its own fence; how each writer family obtains it is decided slice by slice.
- **Provider limits** (official D1 limits page): 100 bound parameters, 100 000 bytes per statement, 2 000 000 bytes per string or row, and one batch counts as one query against the 1000 per invocation. The 60-statement canonical batch cap and the 950 statement / 1 000 000 byte owner budget are project caps. The index statements are placed outside the writer's cap so no supported write is refused.
- **S2 editorial debt corrected:** 20 term rows per insert (100 binds / 5 columns), and the UI target paragraph states that no schema is applied and nothing is activated.

## Measured (synthetic titles; a measurement, not a quota)

| Fixture | Statements | Encoded bytes |
| --- | --- | --- |
| 100 typical Films replaced as units | 500 | about 229 000 |
| Heavy Film (title, original, 120 long aliases, over 2 000 rows) | 113 | about 135 000 |
| One full term insert | 1 | 100 bound parameters = 20 rows |

## Open contract question (returned to the Coordinator)

The owner whole-set replace spends up to 947 entry statements of its 950-statement project budget. Adding the index units of the affected Films to the same batch (about 5 statements per typical Film) exceeds it for a large edit, so S3.6 needs the owner budget reconsidered (a diff-based replace, or a budget measured against the provider limits) without reducing supported owner edits. This is not decided in this slice.

## Not done in this slice

No writer calls the seam, the Worker bundle does not include it, no schema is applied and no row is written anywhere. Reconciliation (S3b), backfill (S4) and the read route (S5) are out of scope. AIR-808 is not complete until the inventory is closed.
