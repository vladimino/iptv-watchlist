# AIR-764 — the cast reader trusts the Film revision

15 Dec 2026. Offline. No production read or write, no flag, no migration.

`catalogEmbeddedCast` used to count `film_person_credit_record` rows before and after the credit selection. That count is gone. The reader still compares `canonical_revision` of kind `film` for the identity chain, and it still re-reads the Person revisions of the holders it served.

A credit insert and a same-count holder rewrite refuse the read when they bump the Film revision, which is what `writeRecordEvidence`, `mergePersons`, `splitPerson`, `mutateFilm` and `mergeFilms` do in the same batch as the credit change. `person_reader.ready` stays false.

`IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs` on this tree, one cohort, six routes. `counts` is 0 on programme, watchlist and nonempty Finds, in both modes, including the overlapping reads. Writes are 0. Canonical programme 1,558 statements, 591 invocations, 19,119 returned rows. Canonical watchlist 1,549 statements, 583 invocations, 19,034 rows. Canonical Finds 136 statements, 128 invocations, 6,909 rows. Legacy programme 296/293/6,983, legacy watchlist 289/286/6,907, legacy Finds 105/97/6,883. The grouped credit count that this reader no longer sends, run on that same cohort database over every film id, took 40,867 VM-steps. Returned rows are sqlite result rows, not billed reads. The sampled Node heap in the similar-cast log is not the isolate peak. The peak-memory gate stays open.
