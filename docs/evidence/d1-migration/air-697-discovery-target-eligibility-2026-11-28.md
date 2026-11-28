# AIR-697: which Film Discovery assigns showings to, and what a Watchlist admission changes

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · documentation only: code reading, no test run, no production read. It follows [the showings reading](air-697-showings-readiness-code-review-2026-11-28.md) and settles its open question on target eligibility. It proves nothing about the 10-minute SLA.

## The target is Discovery's own record, not the canonical Film

- The resolver decides against the **sealed programme members** only. `knownTmdb` is built from `report.films` of the pinned run (`src/discovery.js`, around lines 921 and 1440). A TMDB id that is a sealed member is attached to that member's id; every other verified TMDB id gets Discovery's own catalog record `tmdb_<id>` and its own `discovery_admission` row (`id = knownTmdb.get(tmdb) || 'tmdb_' + tmdb`, line 1261).
- The slot writer's eligibility guard (`assignObservationSlots`, `replayUnassignedSlots`, `SLOT_INSERT_SQL` in `src/discovery-authority.js`) accepts exactly these two targets: a sealed member with a matching TMDB id, or a current `discovery_admission` with the legacy key `tmdb_<id>`.
- So a canonical `film:tmdb:<id>` created by the Letterboxd rated admission is **not a target and is not needed as one**. A really new Watchlist Film is, to Discovery, an ordinary non-watchlist catalog Film (ADR 0142 example 2; `tests/discovery-slot-assignment.mjs` asserts a catalog Film takes slots and does not join the watchlist).
- The join to the Watchlist card is then made **by TMDB id at read time**: `composeWatchlist` takes shows from programme films and from Discovery-assigned `catalogFilms` by `tmdbId`, for a member whose identity is trusted (`tests/watchlist-composition.mjs`). No Discovery write is needed after the admission for a broadcast Discovery has already verified.

## What follows (each point is a reading, not a measurement)

1. **Already verified broadcast.** If Discovery verified the observation before the user added the film, its slot rows already exist under `tmdb_<id>`. The admission only makes the TMDB id trusted for the member; the read-time join then shows the showings with no waiting. This is the case the replay lap and the terminal workflow state do **not** affect.
2. **Unresolved or unverified observation.** The resolver has to verify it (TMDB check, existing owner and cooldown rules). Nothing in the Watchlist admission starts or prioritises Discovery ("Discovery never reads Watchlist state"), so the wait is the Discovery Workflow's own cadence. The terminal states (`complete`, `backlog_empty`) with a no-op fast tick, and the 30-minute replay lap rest, are the barriers recorded earlier; the lap rest governs the bulk replay of verified observations, not a first verification.
3. **No airing / stale programme.** Unchanged: claimed only with positive coverage, otherwise unknown.

So the canonical-only Film is **not** a blocker; the earlier suspicion (P1-A of PR #1107) is resolved by reading. The open question is only case 2: how long a new, unverified observation of a Watchlist title waits for a Discovery chunk after the Workflow went terminal.

## Still to be shown (offline, evidence only)

- A harness with the real scheduler and reconcile and an advancing clock: a completed Discovery queue, then a natural Watchlist admission whose title has an unverified observation; measure whether and when a chunk starts and verifies it, and what the completed programme and `/api/watchlist` then return (confirmed shows, or unknown with `scheduleKnown:false`). A clock reproduces the barrier; it does not give production latency.
- If case 2 shows a wait beyond 10 minutes, a short reuse-first concept brief on ADR 0142 and ADR 0174 (an existing-chunk wake after admission), not a new writer or scheduler.
- Still open on the card: real enrichment output, the serving read model, measured latency, SLA-breach visibility, the lost-wake case.
