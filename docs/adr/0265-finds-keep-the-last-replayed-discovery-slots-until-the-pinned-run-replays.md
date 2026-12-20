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

**Decision 1: the Finds readers serve a *carry-over* of discovery slots while the pinned run has not finished its own replay.** Two readers change, and only them: the Finds list and its shows (`readFindsPage`) and the completed programme read (`catalogFilms`). The effective discovery rows of a read are:

- every `basis='discovery'` row of the **pinned** run, always; plus
- while the carry-over is active, every `basis='discovery'` row of the **carry-over run** whose `(channel_id, start_ms)` is **not occupied in the pinned run** (by a row of any `basis`).

The pinned run always wins a slot. This is the same occupancy rule that the conditional insert of ADR 0142 decision 4 already applies (`NOT EXISTS ... programme_run_id, channel_id, start_ms`), so a broadcast that the new programme shows differently or with another Film is never shown from the old run. A Film that is a member of the pinned programme or of the current Watchlist is excluded exactly as today (the existing `FINDS_GENERATION_MEMBER` and `FINDS_CURRENT_MEMBER` filters stay on the pinned run); consumed (watched/rated) Films stay excluded.

**Decision 2: the carry-over run is the newest earlier generation whose Discovery replay was complete, not the immediate predecessor.** A chain of pins (A, then B before B replayed, then C) must keep serving A's replayed slots; the immediate predecessor B is sparse. "Replay complete" for a run means that the cheap pass finished one full lap of the replay over the current verified observations of that run (the lap that the Discovery status already records as the replay lap; ADR 0142 decision 5). The implementation derives the carry-over run by reading that fact. **Where the fact lives is an implementation question** of this ADR: it uses the existing Discovery status if the lap of a run is readable from D1 without a schema change. If it is not, the implementation stops and asks for a separate owner GO for the one bounded column; this ADR does not authorize a migration.

**Decision 3: the carry-over ends when the pinned run has finished its replay, and nowhere else.** From that read on, the readers serve the pinned run only (current behaviour). No per-slot expiry, no time-to-live and no persisted "carry-over" state: the end is derived from the same replay-complete fact (compute first). No control row, no second pointer and no copy of slots exist. The state "two programmes mixed" is therefore transitional by construction, bounded by the replay of one run.

**Decision 4: nothing is written, nothing is admitted, nothing moves.** The pin, the programme generation, its SLA and the EPG writer are unchanged. ADR 0175 stands as written: no new Discovery chunk before the certificate, the pause is not weakened, and the carry-over reads rows that already exist; it admits nothing. ADR 0142 stays binding for ownership: the rows of run A are not re-addressed to run B, and `published_epg_show` of the pinned run gets no row from this change. GET and HEAD remain write-free (`tests/get-write-audit.mjs`). The Prediction queue signature (`assignedShowsSignature`) keeps reading the pinned run only, so predictions priority is not changed by the carry-over.

**Decision 5: first-run and cold cases.** If no earlier replay-complete run exists (first generation, or Discovery never completed), the carry-over is empty and the readers behave as today. If the carry-over run's rows are gone, the same applies: an absent carry-over is an empty carry-over, never an error.

**Not decided here:** any change of the pin, its SLA or the certificate; Watchlist membership; S8c / admission; the replay budget or its speed; deletion or retention of old generations; the canonical Film or predictions; a forced EPG or Discovery run; flags, Tasks, Access, schema.

## Alternatives considered

Only the three candidates named on the card are considered, briefly, because the outcome was already chosen by the owner.

- **A. Read-side carry-over (this ADR).** No new writer, no new state, ADR 0142 and ADR 0175 unchanged; the cost is a bounded two-run read in two SQL statements and one replay-complete fact.
- **B. Copy-forward at the pin.** Copy A's discovery rows into B inside or right after the pointer batch. Rejected: it is a *new admission* of about 7k slots before the certificate (conflicts with ADR 0175), bypasses the decision-first conditional insert and the evidence-drift check of ADR 0142 decisions 4 and 5, enlarges the pointer batch, and leaves rows of unverified slots in B that replay would then have to reconcile.
- **C. Independent Finds pin.** A second pointer for Finds that moves to B when B has replayed. Rejected: it is the second programme pointer and a new persisted control state that compute-first asks to justify, and the Finds page would mix B's members with A's discovery slots permanently by design instead of transitionally.
- **D. Delay the programme pin until Discovery has replayed.** Excluded by the owner on the card (it would change the programme SLA).

## Consequences

- After a pin, `GET /api/catalog/available` is not empty while A had replayed slots and B has not replayed; after B's replay the readers serve only B.
- A broadcast that was in A's programme and was **removed** from B's programme can appear in Finds for the length of B's replay if B has no row at that `(channel, start)`. This is the accepted transitional cost of the owner's outcome; the occupancy rule removes every slot where B shows anything else, and the window is bounded by one replay.
- The Finds page SQL gains a second run id parameter and a derived `carryOver` source; the cost is one more index range of `published_epg_show_by_generation` and one bounded read of the replay-complete fact per page; it must be measured with the real schema before delivery.
- New complexity: a transitional read path with an exit condition (Decision 3). It is retired by construction when B's replay completes; no permanent compatibility layer remains.
- Risk: a wrong replay-complete fact would either keep A's rows too long or end the carry-over too early. The test matrix below covers both.

## Recovery and migration boundary

Everything here is a code change on the read path. A code revert restores today's behaviour and writes nothing. It does not touch D1 or R2. Forbidden without a separate owner GO: flags, Tasks, Access, forced EPG, Discovery, TMDB or Predictions runs, retries or lease resets, D1 or R2 writes, schema apply, cutover. An ADR never authorizes an operation. Accepting this ADR authorizes the implementation of Decisions 1 to 5 only.

Required tests (offline, real schema): pin B with 0 to N discovery slots while A has a complete catalog, so the page is not empty and carries A's slots not occupied in B; B's replay complete, so only B is served; partial fill; occupied-slot rule with a title-match row and with a discovery row of another Film; member and consumed exclusions; a chain A then B then C with B unreplayed; no earlier complete run; the fence reads (`published_epg_fence`) for both runs; ADR 0175 certificate unchanged; `tests/get-write-audit.mjs`. Natural acceptance: the next natural EPG pin and replay after the certificate, not a forced run; if no natural pin exists at delivery, the card goes to `Верификация`, not a false PASS.

## Evidence

- **Original decision:** [AIR-976 registration comment, 20 Dec 2026 17:28 Madrid](https://trello.com/c/BNpy4TFL).
- **Implementation:** not started.
- **Dated verification:** [20 Dec 2026 observation](../evidence/discovery/air-976-pin-empties-finds-2026-12-20.md) (generation 543 to 544).
- **Uncertainty:** where the per-run replay-complete fact is durably readable; the replay duration distribution; whether removed broadcasts are frequent enough to matter in practice.

## Follow-ups

Implementation card work follows Accept. Documentation: `docs/architecture/epg-and-availability.md`, and on delivery `docs/reference/domain/candidate-discovery.md` and the catalog API reference for the reading contract.
