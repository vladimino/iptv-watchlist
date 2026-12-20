# ADR 0265: Finds keep reading the last replayed Discovery slots until the pinned run has replayed its own

**Status:** Proposed  
**Original decision date:** 2026-12-20 (product outcome only; the mechanism is not yet accepted)  
**Recorded at:** 2026-12-20  
**Approval source:** not documented for the mechanism. The Product Owner chose the outcome on 2026-12-20 on [AIR-976](https://trello.com/c/BNpy4TFL): a *transparent* switch, where the previous Discovery showings stay visible until the new ones replace them and there is no window of "programme exists, Finds empty". The Owner Accept of this ADR (including the qualifications below) is pending and is the merge gate.  
**Related work:** [AIR-976](https://trello.com/c/BNpy4TFL); [ADR 0142](0142-epg-owned-generation-addressed-discovery-slots.md) / [AIR-480](https://trello.com/c/ZS0Xdrlq); [ADR 0175](0175-epg-priority-holds-until-run-complete.md) / [AIR-539](https://trello.com/c/2eYDrWBS); [evidence 20 Dec 2026](../evidence/discovery/air-976-pin-empties-finds-2026-12-20.md)  
**Supersedes:** None. It **qualifies** decisions 11 and 12 of ADR 0142 (which rows a reader of the Finds list and of the completed programme takes as "the assigned rows of the run"). It does **not** qualify ADR 0175.  
**Superseded by:** None

## Context

Confirmed from code on `main` (`57996e7`) and from the observation recorded in the evidence file:

1. `published_epg_authority.programme_run_id` is the pin. `GET /api/catalog/available` reads the Finds list from `published_epg_show` rows of **the pinned run** with `basis='discovery'` (`findsPageQuery`, `FINDS_PAGE_SHOWS_SQL` in `src/published-epg.js`). The completed programme read builds `catalogFilms` from the same rows (`readCompletedProgramme`). Rows with another `basis` are title-match showings of members.
2. Discovery slots are per `programme_run_id` (ADR 0142 decision 4). A slot of run B is written only by the guarded conditional insert, after the decision of the observation, and only for the **pinned** run. For a new run the cheap pass restores them by **replay** from the stored verified decisions, without TMDB calls.
3. Since ADR 0175, a new Discovery chunk is admitted only after the certificate (`finalized_run_id = programme_run_id`), not when the pointer moves. So between the pointer batch and the first replay chunk the pinned run B has no discovery slots at all, and the replay then fills them over a period that depends on lease contention and on the replay budget (`replayUnassignedSlots`, `PAGED_REPLAY_BUDGET_MS`).
4. The rows of run A, the previous generation, are not deleted by the pin: the only deletion of a run's show rows is the replace of that same run (`published-epg.js`, `clears`), and the previous generation "remains readable" (`epg-and-availability.md`).
5. Observed 20 Dec 2026 (Madrid, Worker 1554): generation 543 held about 7180 discovery slots; generation 544 right after the pin held 1 to 2, while its title-match showings existed. `GET /api/catalog/available` returned 200 with `films: 0`. Canonical Film and predictions were intact.

The cause is therefore the combination of two accepted contracts (per-run slots, ADR 0142; admission after certificate, ADR 0175) with a reader that follows the pointer immediately. It is not a deletion and not a Discovery failure.

## Decision

**Decision 1: the readers of the assigned discovery rows serve a *carry-over* while the pinned run has not finished its own replay.** Three readers change, and only them, all through one shared SQL predicate (no second copy of the rule): the Finds list and its shows (`readFindsPage`, both statements), the completed programme read (`readCompletedProgramme`, which feeds `catalogFilms`, `GET /api/programme` and the prediction queue's read of the programme) and the signature of the assigned shows (`assignedShowsSignature`, Decision 5). The effective discovery rows of a read are:

- every `basis='discovery'` row of the **pinned** run, always; plus
- while the carry-over is active, every `basis='discovery'` row of the **carry-over run** whose `(channel_id, start_ms)` is **not occupied in the pinned run** (by a row of any `basis`).

The pinned run always wins a slot. This is the same occupancy rule that the conditional insert of ADR 0142 decision 4 already applies (`NOT EXISTS ... programme_run_id, channel_id, start_ms`), so a broadcast that the new programme shows differently or with another Film is never shown from the old run. A Film that is a member of the pinned programme or of the current Watchlist is excluded exactly as today (the existing `FINDS_GENERATION_MEMBER` and `FINDS_CURRENT_MEMBER` filters stay on the pinned run); consumed (watched/rated) Films stay excluded.

**Decision 2: the carry-over run is the newest earlier generation that is *marked replayed*; the mark is one durable fact per run, written once by Discovery.** The Discovery status cannot say it: `writeStatus` (`src/discovery-authority.js`) overwrites the single `discovery_status` row and the single `discovery_checkpoint` row, so the first checkpoint of run B erases what was known about run A, and a lap clock lives only in that one JSON. The cost-free derivations do not work either: "no verified observation has a free slot" never becomes true while a slot stays in `evidence_drift` (ADR 0142 decision 6), and `replayCoverage` is an upper bound that a count cannot turn into completion. So the ADR adds the smallest persisted fact that has a clear owner:

- **What:** one nullable column `discovery_replayed_at TEXT` on `published_epg_generation` (one row per run, retained with the generation). Additive; no index; no change to any other table.
- **Who and when writes it:** the Discovery cheap pass, under the Discovery lease and the existing fences, in the same chunk in which the replay slice reports a **complete lap** for the run that is pinned (`replayRun.complete === true`, not `stale`, not `refused`, the lap having started from the empty cursor of this run, which `sameRun` already resets per run). The statement is `UPDATE published_epg_generation SET discovery_replayed_at = COALESCE(discovery_replayed_at, ?) WHERE programme_run_id = ? AND EXISTS (pinned run is this run)`: **write-once, never cleared**. A later partial checkpoint, a revalidation or a new lap does not touch it.
- **Who reads it:** the three readers of Decision 1, once per request.
- **Selection:** the *pinned marker* is read first. If the pinned run is marked, the carry-over is **off**. Otherwise the carry-over run is the newest generation strictly older than the pinned one (by `created_at`, then `programme_run_id`) whose mark is not null; none means an empty carry-over.
- **Chain A, B, C:** pin B before B replayed: B unmarked, A marked, so the carry-over is A. Pin C before B is marked: B is unmarked, so it is still A (B, the immediate predecessor, is sparse and is skipped). B is marked later while it is still pinned: B reads B only. Pin C after B was marked: the carry-over is B, and A is never chosen again because B is newer and marked.
- **No return of A after B replayed:** the pinned B is marked, the carry-over is off from that read on, and the mark cannot be cleared; a later partial checkpoint of the status row cannot reopen it because the readers no longer read the status.
- **Consistency across the statements of one request:** a request resolves `(pinned, carryOverRunOrNull)` **once**, before the first statement, and binds those two ids into every statement of the request (the page, the shows of the page and the completed read). A mark written between two statements changes nothing in a request already resolved, so the page and its shows never come from different rules. The existing generation fence (`published_epg_fence`) still brackets the request; the mark write does not move `published_epg_authority.generation`.
- **Migration boundary:** this is a schema change. The number is assigned by the owner, the apply is a separate owner operation, and neither is authorized here. Code before the column exists probes for it and reads as "no mark anywhere", which is today's behaviour. **Backfill:** with no mark on the run pinned at delivery, the first pin after delivery has no carry-over source and Finds empty once more; the carry-over protects from the pin after the first run that was marked. Marking the currently pinned run once is an owner-gated D1 write that this ADR does not authorize, and natural acceptance is therefore the second natural pin after delivery unless that write is approved.

**Decision 3: the carry-over ends when the pinned run has finished its replay, and nowhere else.** From that read on, the readers serve the pinned run only (current behaviour). No per-slot expiry and no time-to-live: the end is the pinned run's own mark (Decision 2), the only persisted fact. No carry-over state, no control row, no second pointer and no copy of slots exist. The state "two programmes mixed" is therefore transitional by construction, bounded by the replay of one run.

**Decision 4: nothing else is written, admitted or moved.** The pin, the programme generation, its SLA and the EPG writer are unchanged. ADR 0175 stands as written: no new Discovery chunk before the certificate and the pause is not weakened; the carry-over reads rows that already exist and admits nothing. ADR 0142 stays binding for ownership: the rows of run A are not re-addressed to run B and `published_epg_show` gets no row from this change. The only new write is the once-per-run mark of Decision 2, by the Discovery chunk that already holds the lease. GET and HEAD remain write-free (`tests/get-write-audit.mjs`). Canonical Film and predictions are not touched.

**Decision 5: the Prediction queue follows the effective set, so its Hot basis changes with it; the owner accepts a temporary Hot change.** The queue reads the programme through the completed read (`readDocumentAt` of `programme`), so it sees the carry-over rows as availability while the carry-over is on. `assignedShowsSignature` is changed to hash the **same effective set** (pinned rows plus carried rows by the shared predicate), so the signature moves when the carry-over turns off and when carried rows are replaced. The next batch preflight then sees `shows_signature_changed` and rebuilds hot/cold. If the last replay step adds no row and the carried rows that remain are exactly the ones B now holds, the effective set is unchanged and nothing needs to be rebuilt; if rows disappear because the mark turned the carry-over off, the set changed and the order is rebuilt at the next preflight, not instantly. Between the turn-off and that preflight the ranking can use the old basis; that bounded lag is accepted. A queue cannot hold a signature of the carried set longer than one run, because a new pin changes `programmeRunId` and the queue is already due.

**Mirrors.** The EPG R2 mirrors stay after the Predictions move to D1 and serve only a stored-copy read with an unverified-availability label during a temporary D1 failure ([ADR 0177](0177-read-only-mirror-fallback-for-film-and-programme.md)). `GET /api/catalog/available` has no such fallback. If a mirror writer publishes the completed programme while the carry-over is on, the mirror can hold the transitional programme; the routine reconciliation of the mirrors after the replay (the hourly ensure, [ADR 0108](0108-epg-mirror-reconciliation-writer.md)) replaces it, and the label already says the copy is unverified. No new mirror writer is added.

**Decision 6: first-run and cold cases.** If no earlier replay-complete run exists (first generation, or Discovery never completed), the carry-over is empty and the readers behave as today. If the carry-over run's rows are gone, the same applies: an absent carry-over is an empty carry-over, never an error.

**Not decided here:** any change of the pin, its SLA or the certificate; Watchlist membership; S8c / admission; the replay budget or its speed; deletion or retention of old generations; the canonical Film or predictions themselves; a forced EPG or Discovery run; flags, Tasks, Access; the migration number, its apply or a backfill of the mark.

## Alternatives considered

Only the three candidates named on the card are considered, briefly, because the outcome was already chosen by the owner.

- **A. Read-side carry-over (this ADR).** No copy of slots and no second pointer; one write-once mark per run, ADR 0142 ownership and ADR 0175 unchanged; the cost is a bounded two-run read in the three statements of Decision 1 and one persisted per-run mark.
- **B. Copy-forward at the pin.** Copy A's discovery rows into B inside or right after the pointer batch. Rejected: it is a *new admission* of about 7k slots before the certificate (conflicts with ADR 0175), bypasses the decision-first conditional insert and the evidence-drift check of ADR 0142 decisions 4 and 5, enlarges the pointer batch, and leaves rows of unverified slots in B that replay would then have to reconcile.
- **C. Independent Finds pin.** A second pointer for Finds that moves to B when B has replayed. Rejected: it is the second programme pointer and a new persisted control state that compute-first asks to justify, and the Finds page would mix B's members with A's discovery slots permanently by design instead of transitionally.
- **D. Delay the programme pin until Discovery has replayed.** Excluded by the owner on the card (it would change the programme SLA).

## Consequences

- After a pin, `GET /api/catalog/available` is not empty while A had replayed slots and B has not replayed; after B's replay the readers serve only B.
- The Prediction queue sees carried rows as availability while the carry-over is on and rebuilds its Hot basis at the next preflight after it ends (Decision 5).
- A broadcast that was in A's programme and was **removed** from B's programme can appear in Finds for the length of B's replay if B has no row at that `(channel, start)`. This is the accepted transitional cost of the owner's outcome; the occupancy rule removes every slot where B shows anything else, and the window is bounded by one replay.
- Read cost, measured offline on the real migration chain with 7 000 slots in A ([evidence](../evidence/discovery/air-976-carry-over-read-cost-2026-12-20.md), local SQLite times, not D1 times): the page statement goes from 11.9 ms to 28.7 ms with B half filled and from 0 rows to 16 rows with B empty, and is unchanged with the carry-over off; the completed read serves up to 6 700 carried rows (10.7 to 16.8 ms). Every plan uses `published_epg_show_by_generation`; the occupancy test is one index seek per carried row.
- New complexity: a transitional read path with an exit condition (Decision 3). It is retired by construction when B's replay completes; no permanent compatibility layer remains.
- New persisted fact: one write-once column with one writer; a wrong mark would either keep A's rows too long or end the carry-over too early. The test matrix below covers both.
- The "two readers, no writes" wording of the registration is **superseded** by Decisions 1, 2 and 5: three readers, one column, one write.

## Recovery and migration boundary

Code is revertible: a revert restores today's reads and stops the mark write; the column and any marks stay, harmless. The column itself is an additive schema change that needs an owner-assigned number and a separate owner-approved apply; neither is authorized here, and a retirement of the column is a later migration. Forbidden without a separate owner GO: flags, Tasks, Access, forced EPG, Discovery, TMDB or Predictions runs, retries or lease resets, D1 or R2 writes, schema apply, cutover. An ADR never authorizes an operation. Accepting this ADR authorizes the implementation of Decisions 1 to 5 only.

Required tests (offline, real schema): pin B with 0 to N discovery slots while A has a complete catalog, so the page is not empty and carries A's slots not occupied in B; B's replay complete, so only B is served; partial fill; occupied-slot rule with a title-match row and with a discovery row of another Film; member and consumed exclusions; a chain A then B then C with B unreplayed, then B marked while pinned, then C with B marked (A is never chosen again); a partial checkpoint after the mark; a mark written between the page and the shows statements of one request; the migration absent (reads as no mark); no earlier complete run; the fence reads (`published_epg_fence`) for both runs; ADR 0175 certificate unchanged; `tests/get-write-audit.mjs`. Natural acceptance: the next natural EPG pin and replay after the certificate, not a forced run; if no natural pin exists at delivery, the card goes to `Верификация`, not a false PASS.

## Evidence

- **Original decision:** [AIR-976 registration comment, 20 Dec 2026 17:28 Madrid](https://trello.com/c/BNpy4TFL).
- **Implementation:** not started. Offline read-cost measurement: [evidence](../evidence/discovery/air-976-carry-over-read-cost-2026-12-20.md), `scripts/air-976-carry-over-measure.mjs`.
- **Dated verification:** [20 Dec 2026 observation](../evidence/discovery/air-976-pin-empties-finds-2026-12-20.md) (generation 543 to 544).
- **Uncertainty:** the replay duration distribution; D1 (not local SQLite) read cost of the carry-over statements; whether removed broadcasts are frequent enough to matter in practice.

## Follow-ups

Implementation card work follows Accept. Documentation: `docs/architecture/epg-and-availability.md`, and on delivery `docs/reference/domain/candidate-discovery.md` and the catalog API reference for the reading contract.
