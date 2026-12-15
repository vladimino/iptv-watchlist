# AIR-949 S8a: owed admission handoff before the Producer switch

15 Dec 2026, offline, on the real migration chain. No production read or write. The Producer is not switched.

## What was traced

`prePlanFilmFacts` with `requireExisting: true` throws `film_person_precondition` before any `canonical_write_receipt` row exists. A restart of that path has nothing to resume. Discovery's live sweep still admits directly and is not called by this delivery.

## Inert mechanism

`src/canonical-producer-admission-handoff.js` is not imported by `src/worker.js`, `src/canonical-producer-workflow.js` or `src/canonical-discovery-admission-producer.js`.

Selection is a keyset. `EXPLAIN QUERY PLAN` of the Discovery read is `SEARCH a USING INDEX discovery_admission_identity (media_kind=? AND tmdb_id>?)`. The trusted-claim exclusion seeks `film_external_id_one_trusted`. A page of two unowned movies advances `tmdb_id`, and the next call returns the following page. A movie named by both the Watchlist and Discovery is one target. An unresolved raw lid, a movie whose Film already holds the trusted claim, a TMDB-only Film row, a TV admission and a pending admission are not selected. No reverse lookup.

The handoff is one Producer slice: the pending `film_admission` receipt and the open `film_facts` unit commit together. A statement that fails inside that slice leaves neither row. The receipt has no `admission:tmdb:<n>` key. A second handoff does not insert a second receipt and creates no Film.

## Recovery that the test actually runs

`reconcileDiscoveryMovie` admits the owed movie. The same call again returns `present`, with one Film and one applied `admission:tmdb:44` receipt. While `film_person_authority` is `held` at generation 3 the synthetic receipt stays `pending`. After the marker returns to `d1`/`open` at generation 4, that receipt is abandoned with `settled_by_film_admission`. It is never `applied`.

`applyFilmFacts` writes `film_metadata.year=1999` once. A second call keeps the Film revision and a single applied `film_facts` receipt. Resume then settles that run's unit. A trusted claim on `film:lb:77` does not unlock the unit `film:tmdb:77`, writes no metadata, and `completeOwedPass` stays `owed`. A `film_person_unavailable` failure after the first of two Films stops the run and leaves the later unit open. `completeOwedPass` counts only that run's live `film_facts` rows. A witness other than the run's `source_generation` returns `superseded` and does not mark the pass passed. After the owed unit is settled, the matching witness completes the pass with `open_at_completion=0`.

Switching the Producer remains a separate card.
