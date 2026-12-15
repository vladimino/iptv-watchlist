# AIR-949 S8a: owed admission handoff before the Producer switch

15 Dec 2026, offline. No production read or write. The Producer is not switched and the Film-creating `film_facts` branch is not fenced.

## What was traced

At `main`, `prePlanFilmFacts` with `requireExisting: true` throws `film_person_precondition` before any `canonical_write_receipt` row exists (`src/canonical-producer-adapters.js`). A restart therefore has nothing to resume. Discovery's live sweep still admits directly; this delivery does not call it.

## Inert mechanism

`src/canonical-producer-admission-handoff.js` is not imported by `src/worker.js`, `src/canonical-producer-workflow.js` or `src/canonical-discovery-admission-producer.js`.

Selection, on the real migration chain:

- A listed Watchlist id that `resolveSourceIdentitiesEach` answers as an unclaimed movie (`tmdb_11`) is selected.
- A current Discovery movie admission with canonical identity `tmdb:<id>`, no trusted `tmdb` claim and no `film` row (`44`) is selected through `discovery_admission_identity` and `film_external_id_by_scheme_value`.
- An unresolved raw lid, a movie whose Film already holds the trusted claim (`22`, no credit rows), a TMDB-only Film row (`33`), a TV admission and a pending admission are not selected.
- No reverse lookup.

The handoff writes a `film_admission` receipt that stops at `film_person_precondition` and an open `film_facts` unit (`retry_owner='unit'`) in one Producer slice. A second call keeps two receipts and two live units and creates no `film:tmdb:11` or `film:tmdb:44` row.

## Recovery

`dueResults` returns both units. `completeOwedPass` answers `owed` while either is live. Moving `film_person_authority` from generation 2 through `held` to generation 4 leaves the receipts unapplied at marker generation 2. A second EPG run (`gen-2`) does not take the units of `gen-1`. After only `film:tmdb:44` exists, resume invokes the caller's apply once and leaves `film:tmdb:11` due. A `producer_storage` stop does not settle the remaining unit.

Switching the Producer remains a separate card.
