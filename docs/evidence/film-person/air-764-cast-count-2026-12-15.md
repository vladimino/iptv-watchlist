# AIR-764 — the cast reader trusts the Film revision

15 Dec 2026. Offline. No production read or write, no flag, no migration.

`catalogEmbeddedCast` used to count `film_person_credit_record` rows before and after the credit selection. That count is gone. The reader still compares `canonical_revision` of kind `film` for the identity chain, and it still re-reads the Person revisions of the holders it served.

A credit insert and a same-count holder rewrite refuse the read when they bump the Film revision, which is what `writeRecordEvidence`, `mergePersons`, `splitPerson`, `mutateFilm` and `mergeFilms` do in the same batch as the credit change. `person_reader.ready` stays false.

`IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs` on the existing 1,102-film cohort: the canonical programme read is 1,558 statements and 19,119 returned rows, with `counts` 0. The same route before this change was 1,560 statements and 21,321 rows. The two missing statements are the before and after credit counts, and the 2,202 missing rows are those grouped counts. The rank-index probe is unchanged at 4,540 → 4,109 VM-steps. These are scratch sqlite figures, not billed scans or the isolate peak.
