# AIR-697: how a new Watchlist Film gets showings, by code and ADR reading

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · documentation only, no code, no test run, no production read. Fourth slice, a factual preparation for the Discovery/serving step. It proves nothing about the 10-minute SLA.

## What the code and ADR 0142 establish

1. **Read side.** [`composeWatchlist`](../../../src/domain/watchlist-composition.js) shows a new member's showings only from a stored confirmed show row of the pinned run (sealed rows or Discovery-assigned `basis='discovery'` rows, both in the completed read). With none, the card has `shows: []` and `scheduleKnown:false`: unknown, not confirmed empty. It writes nothing.
2. **Assignment is Discovery's, by replay.** ADR 0142 decision 5: the cheap pass of the existing Discovery chunk assigns a missing slot row for every current `verified` observation, for members and catalog Films alike, with no TMDB call. Decision 9: a verified decision whose TMDB id has no catalog Film yet writes nothing (`film_absent`), keeps the decision, and "the replay assigns once the record exists". `film_absent` is a counted outcome in the replay (`src/discovery-authority.js`, covered by `tests/discovery-slot-assignment.mjs` and `tests/discovery-bulk-replay.mjs`).
3. **Consequence for a really new Film.** If Discovery already verified the broadcast observation (it verifies every observation, not only Watchlist ones), the Watchlist admission creates the Film and the NEXT Discovery chunk that runs the cheap pass assigns the slot rows. If the observation was never verified, the resolver has to verify it first (TMDB check). The EPG is not a writer of either step (decision 5, owner decision R2).
4. **Latency is the open point.** ADR 0142 decision 5 states "No maximum latency is promised". What triggers a chunk after the admission is not shown by this reading: the Discovery Workflow is reconciled by the fast cron (`1-59/2 * * * *`, every two minutes) and the hourly tick, and a Watchlist admission does not start or wake Discovery ("Discovery never reads Watchlist state", [discovery-and-resolution](../../architecture/discovery-and-resolution.md)). Whether a chunk with replay work actually starts within minutes of the admission, or only when the Workflow has other pending work or the next scheduled pass, is **not established**.

## The four cases, and what separates them

| Case | Observable |
| --- | --- |
| No airing in the horizon | no observation of the title in the pinned run |
| Unassigned broadcast | an observation exists, no `verified` decision |
| Verified but unassigned slot | a `verified` decision with this TMDB id, no `basis='discovery'` row (replay not yet run, or `film_absent` before the Film existed) |
| Stale or unreadable programme | the completed read fails or the pin is behind |

## Next step (not done here)

An offline Discovery harness on the bundled Worker: a verified decision and an observation exist, a Watchlist admission creates the Film, and the test measures whether and when a chunk assigns the slot and whether the completed programme and `/api/watchlist` then show it, with the clock advancing; plus the unverified-observation case. Only if that shows a real wait beyond 10 minutes is a concept brief justified, reusing the ADR 0142 writer (no write on GET, no guessed slot, no second writer, no full EPG rerun). The real enrichment output and a lost-wake case also remain.
