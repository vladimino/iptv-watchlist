# AIR-949 S8a: owed admission handoff before the Producer switch

15 Dec 2026, offline, on the real migration chain. No production read or write. The Producer is not switched.

## What was traced

`prePlanFilmFacts` with `requireExisting: true` throws `film_person_precondition` before any `canonical_write_receipt` row exists. A restart of that path has nothing to resume. Discovery's live sweep still admits directly and is not called by this delivery.

## Inert mechanism

`src/canonical-producer-admission-handoff.js` is not imported by `src/worker.js`, `src/canonical-producer-workflow.js` or `src/canonical-discovery-admission-producer.js`.

Selection is a keyset. `EXPLAIN QUERY PLAN` of the Discovery read is `SEARCH a USING INDEX discovery_admission_identity (media_kind=? AND tmdb_id>?)`. The trusted-claim exclusion seeks `film_external_id_one_trusted`. A page of two unowned movies advances `tmdb_id`, and the next call returns the following page. A movie named by both the Watchlist and Discovery is one target. An unresolved raw lid, a movie whose Film already holds the trusted claim, a TMDB-only Film row, a TV admission and a pending admission are not selected. No reverse lookup.

The handoff is one Producer slice: the pending `film_admission` receipt and the open `film_facts` unit commit together. A statement that fails inside that slice leaves neither row. The receipt has no `admission:tmdb:<n>` key. A second handoff does not insert a second receipt and creates no Film.

## Recovery that the test actually runs

A Discovery movie is admitted by `reconcileDiscoveryMovie`. The same call again returns `present`, with one Film and one applied `admission:tmdb:44` receipt. A Watchlist movie with no Discovery row is admitted by `admitWatchlistItem` on the existing offline page fixture. A lost reply resubmits the retained envelope and returns `present`, still with no Discovery row. The verified year is `film_rated_admission.year` (1991 for that fixture). Claim provenance has no year. An unresolved raw lid is not selected.

The Discovery unit digest binds the payload year. A changed payload leaves the unit open (`source_changed`); a missing source leaves it open (`source_unavailable`). Neither is a pass: `completeOwedPass` stays `owed`. `applyFilmFacts` asserts the published generation and that year inside the writer batch. Moving the published generation after the opening read and before that batch writes no facts and leaves the unit open. Moving it as the pass commit starts does not mark the run passed. A later call of an unchanged source keeps the Film revision and a single applied `film_facts` receipt. While `film_person_authority` is `held` at generation 3 the synthetic receipt stays `pending`. After the marker returns to `d1`/`open` at generation 4, that receipt is abandoned with `settled_by_film_admission`. It is never `applied`.

A trusted claim on `film:lb:77` does not unlock `film:tmdb:77`. A `film_person_unavailable` failure after the first of two Films stops the run and leaves the later unit open. `skipped` and `unknown` write answers are not treated as applied. A unit is reported resumed only after `settleResult` commits or a lost reply reads the row back as `settled`/`applied`. A `noop` does not run the writer guards, so the settlement batch itself asserts `film_metadata.year` for that film, the source row and the resolver's owner proof. Changing the stored year before that batch, while the source and the owner stay put, leaves the unit open and completion `owed`. A claim that becomes conflicting before that batch leaves the unit open, and completion stays `owed`. A lost settle reply is read back by the exact unit key, including `pass_no`. The resolver's owner proof is asserted inside the facts batch: a claim that moves before that batch writes nothing and leaves the unit open. A route hold between the facts write and the settle leaves the unit open; the next resume settles it. One applied `film_facts` receipt remains. Fifty older due rows of another run fill one `dueResults` page; the next page still settles this run's unit and leaves those fifty open. After the owed unit is settled and the published label still names the run, the pass completes with `open_at_completion=0`.

Switching the Producer remains a separate card.
