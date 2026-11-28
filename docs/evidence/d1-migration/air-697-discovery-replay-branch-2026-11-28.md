# AIR-697: verified-but-unassigned branch, offline with the real authority, read model and recovery plan

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline (sqlite stand-ins, no network, no Cloudflare, no production). Test: `tests/discovery-air697-readiness-clock.mjs`. It follows [the target eligibility reading](air-697-discovery-target-eligibility-2026-11-28.md) and covers **branch 2 only**. It reproduces known barriers; it is **not** a production latency measurement and not SLA proof.

## What the test runs

Fixture in production order (`saveCandidate`): Discovery's own non-member `tmdb_<id>` admission is written before the verified decision, and assignment is a separate later step; the test stops there (an interrupted or deferred assignment), leaving an **eligible** target with no slot row. Real Discovery authority, real `PublishedEpg.readCompletedProgramme`, real `composeWatchlist`, and the **real fast-tick handler and hourly reconcile of the built Worker**, reading the Workflow record persisted through the real authority, the published pointer and the admission gate, with a recording Workflow binding and an explicit clock. No chunk is called manually as evidence of a wake, and no TMDB call is involved. `identityByLid` is supplied by the test: this is **not** the Letterboxd admission or the Watchlist serving route (see limits).

## Results

1. **Verified is not assigned.** The card is `scheduleKnown:false` with no shows (unknown, not an empty fact); no slot row exists.
2. **No wake inside the 10-minute window.** For a persisted terminal record (`complete`, then `backlog_empty`, same generation) the fast tick at +2, +4, +6, +8 and +10 minutes answers `stopped` each time and the hourly reconcile answers `stopped`. The binding sees **no create**, no slot is assigned, the decision row is unchanged, and the card stays unknown for the whole window. Nothing in the existing scheduler path starts the replay for this state.
3. **If the guarded replay is reached, it works.** A same-generation replay assigns exactly one `basis='discovery'` row with no TMDB call, the decision is unchanged, the EPG generation does not move, the card joins the show by trusted TMDB id, and a second replay writes nothing. So the wait is not caused by eligibility, only by the replay not being scheduled.

## Not covered (still open)

- **Watchlist-only path on current canonical authority.** No Letterboxd admission or canonical Film is created here, and the serving route is not called (only `composeWatchlist` on the real completed read). Reusing the open-authority harness with the Discovery authority open, and asserting the exact slot and decision fences on the real route, remains.
- **The replay lap rest.** It lives inside a chunk; the contrast of a runnable chunk under `replayResting`, and an admission immediately after a completed lap, are not exercised.
- **Branch 3 (unverified)** and a real chunk with the resolver, the real runner output, latency and SLA-breach visibility, the lost wake. A harness with an advancing clock reproduces the structural barrier; it is not production latency and not SLA proof.
- No concept is proposed here. The barrier in result 2 is the evidence a later reuse-first brief on ADR 0142 and ADR 0174 would start from (no new writer or scheduler).
