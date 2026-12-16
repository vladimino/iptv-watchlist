# Canonical Producer: owed Film admission inside the pass (inert, activation and rollback envelope)

The Producer plans `film_facts` for Films that already exist. A movie from the eligible Watchlist or Discovery population that has no canonical Film yet is *owed* an admission. This page describes the integrated, **inert** path and the envelope under which it may later be switched on. Nothing here runs in production until a separate, owner-approved operation switches it on. No documentation change authorizes that operation.

## What exists

| Piece | Module | Role |
| --- | --- | --- |
| Handoff, owner recovery, facts resume, settlement | `src/canonical-producer-admission-handoff.js` | One Producer slice records the open `film_facts` unit (the only durable owed state; no receipt is created); the admission owner is recovered movie by movie; the original facts are written once with `requireExisting: true`; the unit is settled only after the write. |
| Pass stage | `src/canonical-producer-owed-stage.js` | `owedAdmissionGate(env, {listed, at})` is a `beforePassComplete` gate. `retainOwedUnit(env)` is the matching `retainOwn` predicate. |
| Pass seam | `src/canonical-producer-driver.js` (`runEpgProducerPass`) | A gate that returns `{run}` has its acknowledged run adopted and the coverage re-read before the completion claim. `params.retainOwn(row)` keeps an owed unit out of the same-run `left_plan` sweep. Both are absent unless a caller passes them. |

The Worker, `runProducerWorkflow`, the Discovery sweep and the live EPG `film_facts` writer do not import the stage or the handoff, and the pass without the two parameters behaves as before. `tests/canonical-producer-owed-integration.mjs` pins both facts.

## Stage contract

One call, inside the pass, after every plan unit has a durable outcome and before the completion claim. The call is budgeted and resumable: it never completes while selection or resume is unfinished.

1. Read the movies this run already holds a live `film_facts` unit for, so they are not selected again.
2. Select owed movies by keyset, page by page: the snapshot's listed Watchlist ids (resolved through `resolveSourceIdentitiesEach`) and current Discovery movies (`discovery_admission_identity`), excluding movies the run already holds. One movie named by both sources is one target. An unresolved raw lid, a movie whose Film already holds the trusted TMDB claim, a TMDB-only Film row, a TV admission and a pending admission are not selected. A Discovery movie without a verified year is recorded as an owed unit (it cannot be settled until the source supplies a year). There is no reverse lookup and no mandatory Letterboxd id. Because recorded movies drop out of the selection, a later call starts past the already handled prefix, so an unresolved prefix cannot starve the tail.
3. Hand off in chunks of `OWED_HANDOFF_CHUNK` (10), one Producer slice each, inside the store's statement cap, then recover each movie's admission through its existing owner (`reconcileDiscoveryMovie` for Discovery; for a Watchlist-only movie the owner is the trusted claim that the Watchlist writer persisted). A movie-scoped failure leaves that unit open; a systemic code (`film_person_unavailable`, `film_person_held`, `film_person_not_open`, `film_person_fence`, `producer_cas_lost`, `producer_not_owner`) stops the pass.
4. Only when the selection read is exhausted, resume every live owed unit of this run: units whose admission never ran (an earlier stop or lost reply) are recovered first; the facts are written (or read back as already applied) and the unit is settled only after the settlement batch re-asserts the source, the stored year and the owner. Exact provenance (digest of an opened or bound owed unit) decides which units are owed; the generic code alone does not.
5. Every read, chunk and unit is admitted against the caller's budget (`admit`), deadline (`clock`/`deadlineAt`) and lease (`leaseGate`). When any is exhausted the call yields at a durable boundary: the pass answers `partial`, never complete, and the next call of the same run continues.
6. Return the acknowledged run row. The driver adopts it before handling a stop, so a stop is committed on the live revision, and a lost reply is reconciled by re-reading the run. The completion claim counts every live `film_facts` result, so an owed unit that is still open yields `open_at_completion > 0` and a freshness other than `current`.

All stage writes use the real clock; no future-dated rows are written. The pass cursor stays on the plan's own position.

## Fences and failure behaviour

- Inside a chain pass the chain fence already travels with `env` and is asserted in every batch of the stage; the stage never replaces it. Outside a chain the retry-shaped generation guard is used. A moved owner nonce or published generation writes nothing and does not pass.
- No receipt is created for the owed state, so the ordinary receipt drain, which refuses any pending Producer receipt, can never be blocked by the stage and never executes a stage-owned receipt.
- Stop after a committed chunk or after a lost reply: the acknowledged (or read-back) run is adopted, the stop is recorded durably, and the next pass of the same run finds the open unit, recovers its admission if needed, writes the facts and settles once. Nothing is recorded twice.
- Rollover: an owed unit of an earlier generation is superseded `left_plan` by the existing cross-run sweep once the new generation's input provenance holds.
- A movie that stays owed (its owner never appears, its source changed) keeps the pass from being `current`. That is intended: the work belongs to the admission source, and the stage never fabricates an owner, a year or a Letterboxd id.

## Activation envelope (for the separate switch card)

Preconditions to verify live, each from an authorized read, never from this page:

- the published EPG authority is `d1` / `open` and names the generation under which the pass runs;
- `film_person_authority` is `d1` / `open`; the Producer chain and its release pin are those the workflow reads;
- no other executor holds the Producer lease for that programme run;
- the previous passes are not in `receipt_state_conflict`, and no unrelated pending `film_admission` receipt exists.

Wiring is one change in `src/canonical-producer-workflow.js`: pass `beforePassComplete` composed of the existing receipt drain and `owedAdmissionGate(scoped, {listed, at, clock, deadlineAt})`, and `retainOwn: retainOwedUnit(scoped)`; the composition must run the receipt drain first and the gate second, as the tests do, and `admit`, `clock`/`deadlineAt` and `leaseGate` must be bound to the instance meter, where `listed` is the raw Watchlist id list of the sealed snapshot. The same retry owner for these units is the existing `retryEpgProducerResultsFenced`; a stage call from the retry entrypoint is part of the same switch.

Compatibility: no schema, flag, Scheduled Task or queue is added. The old live writer (the EPG `film_facts` plan, which creates a Film when it is absent, and the Discovery sweep's direct admission) is not removed by wiring the stage; its retirement is a separate step with its own proof that ordinary runtime no longer depends on it.

Stop conditions (stop and hold, do not retry or reset): `film_person_precondition` arising from the writer for a Film that exists; an owed unit whose digest no longer matches its source across two generations; a growing count of open `film_facts` results after the first full pass; any `receipt_state_conflict`; any `film_admission` receipt created by this path (none should exist).

Rollback: remove the wiring and deploy. Code rollback does not revert data. Admitted Films, applied receipts and settled units are retained as history. Open owed units are ordinary live `film_facts` units: with the stage disabled nothing is stranded (no receipt exists), the units block `current` until the cross-run sweep of the next generation supersedes them `left_plan`, and they are never deleted by rollback.