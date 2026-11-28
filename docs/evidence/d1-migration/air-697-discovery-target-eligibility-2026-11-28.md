# AIR-697: which Film Discovery assigns showings to, and what a Watchlist admission changes

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · documentation only: code reading, no test run, no production read. It follows [the showings reading](air-697-showings-readiness-code-review-2026-11-28.md) and settles its open question on target eligibility. It proves nothing about the 10-minute SLA.

## The target is Discovery's own record, not the canonical Film

- The resolver decides against the **sealed programme members** only. `knownTmdb` is built from `report.films` of the pinned run (`src/discovery.js`, around lines 921 and 1440). A TMDB id that is a sealed member is attached to that member's id; every other verified TMDB id gets Discovery's own catalog record `tmdb_<id>` and its own `discovery_admission` row (`id = knownTmdb.get(tmdb) || 'tmdb_' + tmdb`, line 1261).
- The slot writer's eligibility guard (`assignObservationSlots`, `replayUnassignedSlots`, `SLOT_INSERT_SQL` in `src/discovery-authority.js`) accepts exactly these two targets: a sealed member with a matching TMDB id, or a current `discovery_admission` with the legacy key `tmdb_<id>`.
- So a canonical `film:tmdb:<id>` created by the Letterboxd rated admission is **not a target and is not needed as one**. A really new Watchlist Film is, to Discovery, an ordinary non-watchlist catalog Film (ADR 0142 example 2; `tests/discovery-slot-assignment.mjs` asserts a catalog Film takes slots and does not join the watchlist).
- The join to the Watchlist card is then made **by TMDB id at read time**: `composeWatchlist` takes shows from programme films and from Discovery-assigned `catalogFilms` by `tmdbId`, for a member whose identity is trusted (`tests/watchlist-composition.mjs`). No Discovery write is needed after the admission for a broadcast Discovery has already verified.

## The canonical bridge that already exists (a source projection, not a second Film)

`upsertAdmissions` calls `CanonicalDiscoveryAdmission.admitDiscoveryFilms` (best effort; it does not change the Discovery outcome), and `planAdmissionFilm` resolves the trusted canonical owner or `film:tmdb:<id>`. It is a source projection of Discovery's record into the canonical domain, not a second canonical Film and not a second slot writer. Conflict and redirect refusals stay refusals, and the completed-read identity and fence conditions still apply. This reading does not claim the runtime bridge is proven (a helper test would not prove it).

## What follows (each point is a reading, not a measurement)

"Verified" is not "assigned". `saveCandidate` commits the admission, then the decision, and calls `assignSlots` only afterwards and only if time remains. A crash or yield between those steps, `evidence_drift`, `slot_taken`, `film_absent`, or a changed pin or decision can leave a verified observation without a slot row. `tests/discovery-slot-assignment.mjs` proves `film_absent` with a verified decision and the assignment after the admission, and `evidence_drift` and `slot_taken`; ADR 0142 decisions 5 and 9 describe the repair. An immediate read-time join needs an actually stored, valid, current assigned show and a trusted, non-colliding identity, not just a verified status. Four branches:

1. **Verified and validly assigned.** The stored rows exist under the sealed member or `tmdb_<id>`; the read-time join shows the showings with no waiting. Replay lap and terminal workflow state do not matter.
2. **Verified but not assigned.** Repaired only by the same-generation guarded replay (the cheap pass, no TMDB call to repair a valid existing decision). This is where the 30-minute replay lap rest and the terminal workflow states (`complete`, `backlog_empty`, fast tick no-op) apply. `complete` or `backlog_empty` does not mean every slot is assigned.
3. **Unverified.** Normal verification under the existing owner and cooldown rules (not necessarily a TMDB call: known-alias reuse exists), then assignment. Nothing here promises that such an observation is currently runnable, and the Watchlist admission does not start or prioritise Discovery.
4. **No airing or unreadable programme.** Unchanged: claimed only with positive coverage, otherwise unknown.

The canonical-only Film is not a blocker (resolved by reading). Branches 2 and 3 are the open latency questions.

## Still to be shown (offline, evidence only)

- A harness with the real scheduler and reconcile and an advancing clock: a completed Discovery queue and an admission right after a full replay lap, then a natural Watchlist admission for BOTH a verified-but-unassigned observation and an unverified one (no seeded eligibility in the Watchlist-only path); measure whether and when a chunk starts and verifies it, and what the completed programme and `/api/watchlist` then return (confirmed shows, or unknown with `scheduleKnown:false`). A clock reproduces the barrier; it does not give production latency.
- If branch 2 or 3 shows a wait beyond 10 minutes, a short reuse-first concept brief on ADR 0142 and ADR 0174 (an existing-chunk wake after admission), not a new writer or scheduler, not a new writer or scheduler.
- Still open on the card: real enrichment output, the serving read model, measured latency, SLA-breach visibility, the lost-wake case.
