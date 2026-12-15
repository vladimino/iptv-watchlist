# AIR-764 — film revision follows a credit change

15 Dec 2026. Offline only. No production read or write, no migration, no flag.

`writeRecordEvidence` could insert `film_person_credit_record` rows and bump only the Person. `mergePersons` and `splitPerson` could move `person_id` on those rows, leave the row count unchanged, and bump only the Persons. The catalog cast reader's credit `COUNT(*)` is what refuses the first case today. It cannot see the second.

The writers now bump `canonical_revision` kind `film` for the exact Films whose credit rows that batch inserts or whose holder moves. One statement asserts the revisions read beforehand (a missing row is the legal initial `0`) and one upsert bumps those ids, in the same batch as the Person bumps. A stored replay bumps no Film. `mutateFilm` and `mergeFilms` already bump their Films, so their credit shadow does not bump again.

`tests/canonical-person-film-revision.mjs` (core): two credits of one Film are one bump; a replay does not bump; a Film revision that moves before the batch rolls the credit back; a merge bumps only the Film whose holder moved; a split bumps that Film once and a replay does not.

The catalog reader is unchanged. `person_reader.ready` stays false.
