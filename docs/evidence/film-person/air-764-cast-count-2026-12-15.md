# AIR-764 — the cast reader trusts the Film revision

15 Dec 2026. Offline. No production read or write, no flag, no migration.

`catalogEmbeddedCast` used to count `film_person_credit_record` rows before and after the credit selection. That count is gone. The reader still compares `canonical_revision` of kind `film` for the identity chain, and it still re-reads the Person revisions of the holders it served.

A credit insert and a same-count holder rewrite refuse the read when they bump the Film revision, which is what `writeRecordEvidence`, `mergePersons`, `splitPerson`, `mutateFilm` and `mergeFilms` do in the same batch as the credit change. `person_reader.ready` stays false.

Paired on this tree and the same cohort fixture. The before run is `AIR764_BASELINE=1 IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs` with only `creditCount` restored in the reader. The after run is the same command without that restoration. Statements / invocations / returned rows. Writes are 0 on every arm. The cast samples match across the pair (the test asserts the same ids and the same early and late cast).

| route | before | after |
| --- | --- | --- |
| canonical programme | 1,560 / 593 / 21,321 (`counts` 2) | 1,558 / 591 / 19,119 (`counts` 0) |
| canonical watchlist | 1,551 / 585 / 21,234 (`counts` 2) | 1,549 / 583 / 19,034 (`counts` 0) |
| canonical Finds | 138 / 130 / 6,911 (`counts` 2) | 136 / 128 / 6,909 (`counts` 0) |
| legacy programme | 296 / 293 / 6,983 | 296 / 293 / 6,983 |
| legacy watchlist | 289 / 286 / 6,907 | 289 / 286 / 6,907 |
| legacy Finds | 105 / 97 / 6,883 | 105 / 97 / 6,883 |

The after run also checks `counts` 0 on the overlapping reads. A separate sqlite probe of `COUNT(*)` grouped by every film id on that cohort file, not the route's readable-id list, took 40,867 VM-steps. It is an illustration of the grouped count, not the route cost. Returned rows are sqlite result rows, not billed reads. The sampled Node heap is not the isolate peak. The peak-memory gate stays open.
