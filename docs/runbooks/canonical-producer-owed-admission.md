# Canonical Producer: owed Film admission inside the pass (inert, activation and rollback envelope)

The Producer plans `film_facts` for Films that already exist. A movie from the eligible Watchlist or Discovery population that has no canonical Film yet is *owed* an admission. This page describes the integrated, **inert** path and the envelope under which it may later be switched on. Nothing here runs in production until a separate, owner-approved operation switches it on. No documentation change authorizes that operation.

## What exists

| Piece | Module | Role |
| --- | --- | --- |
| Handoff, owner recovery, facts resume, settlement | `src/canonical-producer-admission-handoff.js` | One Producer slice records the pending `film_admission` receipt and the open `film_facts` unit; the admission owner is recovered movie by movie; the original facts are written once with `requireExisting: true`; the unit is settled only after the write. |
| Pass stage | `src/canonical-producer-owed-stage.js` | `owedAdmissionGate(env, {listed, at})` is a `beforePassComplete` gate. `retainOwedUnit(env)` is the matching `retainOwn` predicate. |
| Pass seam | `src/canonical-producer-driver.js` (`runEpgProducerPass`) | A gate that returns `{run}` has its acknowledged run adopted and the coverage re-read before the completion claim. `params.retainOwn(row)` keeps an owed unit out of the same-run `left_plan` sweep. Both are absent unless a caller passes them. |

The Worker, `runProducerWorkflow`, the Discovery sweep and the live EPG `film_facts` writer do not import the stage or the handoff, and the pass without the two parameters behaves as before. `tests/canonical-producer-owed-integration.mjs` pins both facts.

## Stage contract

One call, inside the pass, after every plan unit has a durable outcome and before the completion claim:

1. Select owed movies by keyset: the snapshot's listed Watchlist ids (resolved through `resolveSourceIdentitiesEach`) and current Discovery movies (`discovery_admission_identity`). One movie named by both sources is one target. An unresolved raw lid, a movie whose Film already holds the trusted TMDB claim, a TMDB-only Film row, a TV admission and a pending admission are not selected. There is no reverse lookup and no mandatory Letterboxd id.
2. Hand off in chunks of `OWED_HANDOFF_CHUNK` (10) movies, one Producer slice each, inside the store's statement cap. A chunk containing a movie the handoff cannot bind (a Discovery payload without a verified year) is handed off movie by movie; that movie stays unrecorded and its siblings are recorded.
3. Recover each movie's admission through its existing owner (`reconcileDiscoveryMovie` for Discovery; for a Watchlist-only movie the owner is the trusted claim that the Watchlist writer persisted). A movie-scoped failure leaves that unit open; a systemic code (`film_person_unavailable`, `film_person_held`, `film_person_not_open`, `film_person_fence`, `producer_cas_lost`, `producer_not_owner`) stops the pass.
4. Resume every owed unit of this run, paging the due results to the end, so rows of other runs cannot hide this run's unit. A unit is settled only after its facts are written (or read back as already applied) and the settlement batch re-asserts the source, the stored year and the owner. The synthetic `film_admission` receipt is then closed as `settled_by_film_admission`.
5. Return the acknowledged run row. The completion claim counts every live `film_facts` result, so an owed unit that is still open yields `open_at_completion > 0` and a freshness other than `current`.

The pass cursor stays on the plan's own position: an owed unit is not a plan entry and never moves it.

## Fences and failure behaviour

- Inside a chain pass the chain fence already travels with `env` and is asserted in every batch of the stage; the stage never replaces it. Outside a chain the retry-shaped generation guard is used. A moved owner nonce or published generation writes nothing and does not pass.
- Lost reply after the handoff commit: the next pass of the same run finds the open unit and resumes it; nothing is recorded twice (one `film_admission` receipt, one applied `film_facts` receipt, one Film).
- Rollover: an owed unit of an earlier generation is superseded `left_plan` by the existing cross-run sweep once the new generation's input provenance holds.
- A movie that stays owed (its owner never appears, its source changed) keeps the pass from being `current`. That is intended: the work belongs to the admission source, and the stage never fabricates an owner, a year or a Letterboxd id.

## Activation envelope (for the separate switch card)

Preconditions to verify live, each from an authorized read, never from this page:

- the published EPG authority is `d1` / `open` and names the generation under which the pass runs;
- `film_person_authority` is `d1` / `open`; the Producer chain and its release pin are those the workflow reads;
- no other executor holds the Producer lease for that programme run;
- the previous passes are not in `receipt_state_conflict`, and no unrelated pending `film_admission` receipt exists.

Wiring is one change in `src/canonical-producer-workflow.js`: pass `beforePassComplete` composed of the existing receipt drain and `owedAdmissionGate(scoped, {listed, at, clock, deadlineAt})`, and `retainOwn: retainOwedUnit(scoped)`, where `listed` is the raw Watchlist id list of the sealed snapshot. The same retry owner for these units is the existing `retryEpgProducerResultsFenced`; a stage call from the retry entrypoint is part of the same switch.

Compatibility: no schema, flag, Scheduled Task or queue is added. The old live writer (the EPG `film_facts` plan, which creates a Film when it is absent, and the Discovery sweep's direct admission) is not removed by wiring the stage; its retirement is a separate step with its own proof that ordinary runtime no longer depends on it.

Stop conditions (stop and hold, do not retry or reset): `film_person_precondition` arising from the writer for a Film that exists; an owed unit whose digest no longer matches its source across two generations; a growing count of open `film_facts` results after the first full pass; any `receipt_state_conflict` naming a `film_admission` receipt.

Rollback: remove the wiring and deploy. Code rollback does not revert data. Admitted Films, applied receipts, settled units and `settled_by_film_admission` receipts are retained as history. Open owed units and their pending synthetic receipts stay live and block `current` until a pass with the stage resumes them or a later generation supersedes them; they are never deleted by rollback.
