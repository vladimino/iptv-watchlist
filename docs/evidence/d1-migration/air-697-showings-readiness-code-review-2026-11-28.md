# AIR-697: how a new Watchlist Film gets showings, by code and ADR reading

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · documentation only, no code, no test run, no production read. Fourth slice, a factual preparation for the Discovery/serving step. It proves nothing about the 10-minute SLA.

## What the code and ADR 0142 establish

1. **Read side.** [`composeWatchlist`](../../../src/domain/watchlist-composition.js) shows a new member's showings only from a stored confirmed show row of the pinned run (sealed rows or Discovery-assigned `basis='discovery'` rows, both in the completed read). With none, the card has `shows: []` and `scheduleKnown:false`: unknown, not confirmed empty. It writes nothing.
2. **Assignment is Discovery's, by replay.** ADR 0142 decision 5: the cheap pass of the existing Discovery chunk assigns a missing slot row for every current `verified` observation, for members and catalog Films alike, with no TMDB call. Decision 9: a verified decision whose TMDB id has no catalog Film yet writes nothing (`film_absent`), keeps the decision, and "the replay assigns once the record exists". `film_absent` is a counted outcome in the replay (`src/discovery-authority.js`, covered by `tests/discovery-slot-assignment.mjs` and `tests/discovery-bulk-replay.mjs`).
3. **Film eligibility is an independent condition, not only latency.** `assignObservationSlots` and `replayUnassignedSlots` (`src/discovery-authority.js`) and the guarded `SLOT_INSERT_SQL` accept a target Film only when the decision's `film_id` is a sealed programme member of the pinned run whose sealed TMDB identity equals the decision's, OR a `discovery_admission` row that is `current`, movie, with the same TMDB id and the exact legacy key `tmdb_<id>`. Otherwise the outcome is `film_absent`. A canonical `film:tmdb:<id>` created by the Letterboxd rated admission is **neither** record. So the earlier statement that the next replay assigns "once the Watchlist admission creates the Film" is **not supported** by the code; whether and how a canonical-only Film becomes an eligible target (through the actual Discovery admission and decision ownership path, `src/film-admission.js` included) is not yet traced.
4. **A concrete cadence barrier is visible in the code.**
   - `PAGED_REPLAY_RELAP_MS = 30 min` (`src/discovery.js`): after a full replay lap the bulk replay is skipped (`replayResting`) until the lap interval expires, even when another chunk runs. An admission immediately after a lap is therefore not replayed by the bulk pass for up to that interval.
   - `DISCOVERY_WORKFLOW_TERMINAL` (`src/discovery-workflow.js`) contains `complete` and `backlog_empty`; for a stopped record with such a reason `workflowRecoveryGate` answers `stopped` and the fast tick (`fastRecoveryPlan`, ADR 0174) is a no-op. The fast tick is a recovery mechanism, not an idle replay scheduler; the hourly ensure also refuses a stopped same-generation continuation. The two-minute cron therefore does not by itself start a replay for a completed queue.
   - The exact state, cursor and lap conditions of a completed queue followed by a new admission are not yet recorded; this reading does not claim a production latency.

## The four cases, and what separates them

| Case | Observable |
| --- | --- |
| No airing in the horizon | positive evidence that the programme and the observation set are complete, readable and current, with no matching confirmed airing and no unresolved potentially matching observation (aliases and identity included). A title that is merely absent proves nothing; without that coverage the state is unknown |
| Unassigned broadcast | an observation exists, no `verified` decision |
| Verified but unassigned slot | a `verified` decision with this TMDB id and no valid assignment at the relevant slot coordinates (`channel_id`, `start_ms`), counting sealed rows as well as `basis='discovery'` rows (replay not yet run, or `film_absent`) |
| Stale or unreadable programme | the completed read fails or the pin is behind |

## Next step (evidence only, nothing implemented)

- Trace `src/film-admission.js` and the Discovery admission and decision ownership path: can a verified observation exist for a TMDB id without the requisite `discovery_admission` or sealed member, and how does the completed programme overlay resolve the target? Distinguish an **eligible existing target** (sealed member or legacy `tmdb_<id>` admission) from a **canonical-only Film**, and test both. The Watchlist-only regression must not seed `discovery_admission` or a programme member, which would mask the gap.
- Reproduce the cadence barriers offline with a clock and the real scheduler and reconcile (natural admission, not a hand-invoked chunk), including a completed queue and an admission right after a full lap. A clock harness reproduces known barriers; it does not prove production latency.
- Keep three cases apart: an existing verified assignment (no TMDB call), an unresolved observation (TMDB under the existing owner and cooldown), and "no airing", which is claimed only with positive coverage of a readable current programme and observation set (a title absent is not proof of no airing, because of aliases and identity). Unknown stays unknown and an SLA failure stays visible.
- If the current guards need a material authority or contract change to admit a canonical-only target, bring a concise reuse-first concept brief (ADR 0142 owner and fences, completed-read projection), not a new writer and not an unconditional relaxed guard.
- Still open: the real enrichment output, the serving read model, measured latency, SLA-breach visibility and the lost-wake case.
