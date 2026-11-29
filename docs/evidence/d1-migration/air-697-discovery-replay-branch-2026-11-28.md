# AIR-697: verified-but-unassigned branch, offline with the real authority, read model and recovery plan

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline (sqlite stand-ins, no network, no Cloudflare, no production). Test: `tests/discovery-air697-readiness-clock.mjs`. It follows [the target eligibility reading](air-697-discovery-target-eligibility-2026-11-28.md) and covers **branch 2 only**. It reproduces known barriers; it is **not** a production latency measurement and not SLA proof.

## What the test runs

Fixture in production order (`saveCandidate`): Discovery's own non-member `tmdb_<id>` admission is written before the verified decision, and assignment is a separate later step; the test stops there (an interrupted or deferred assignment), leaving an **eligible** target with no slot row. Real Discovery authority, real `PublishedEpg.readCompletedProgramme`, real `composeWatchlist`, and the **real fast-tick handler and hourly reconcile of the built Worker**, reading the Workflow record persisted through the real authority, the published pointer and the admission gate, with a recording Workflow binding and an explicit clock. No chunk is called manually as evidence of a wake, and no TMDB call is involved. `identityByLid` is supplied by the test: this is **not** the Letterboxd admission or the Watchlist serving route (see limits).

## Results

1. **Verified is not assigned.** The card is `scheduleKnown:false` with no shows (unknown, not an empty fact); no slot row exists.
2. **No wake inside the modelled window.** The setup lease is released (idle Discovery) and the published pin, the open authority and the admission gate are healthy. The Workflow record and the continuation are persisted through the real authority as a finished run leaves them (terminal `complete` or `backlog_empty`, continuation stage `complete`, same generation). The VM clock is the test's clock and also drives `Date.now()` inside the handlers. In the window 19:58 to 20:08 UTC, which contains the hourly tick at 20:00, the real fast-tick handler at -2, 0, +2, +4, +6, +8 and +10 minutes around :00 answers the **typed** `stopped` every time (asserted per tick, so a `fast_tick_error`, `published_unreadable` or handoff refusal would fail), and the real hourly reconcile at 20:00 answers `stopped`. The binding sees no create; the slot rows (exact coordinates), the decision row and the continuation are unchanged; the workflow record is unchanged apart from the hourly period report and an empty outbox the hourly tick writes itself (AIR-410); the card stays unknown.
3. **Positive control through the same handlers.** A runnable state (a non-terminal stop whose recovery is due, and a continuation that says continue) makes the fast tick hand over and create exactly one instance, so a harness that cannot start anything would fail.
4. **If the guarded replay is reached, it works.** After reacquiring a legitimate lease, a same-generation replay assigns exactly one `basis='discovery'` row at the exact slot coordinates with no TMDB call, the decision is unchanged, the EPG generation does not move, the card joins the show by trusted TMDB id, and a second replay assigns nothing and leaves the assigned rows unchanged.

The clock models a window in which the scheduled handlers run. It is **not** time elapsed after a Sync, and this evidence does not conclude that the replay is the only readiness blocker.

## Integrated route (separate file, same branch)

`tests/discovery-air697-branch2-route.mjs` is the half the clock file does not run. It reuses the open-authority scenario and the real snapshot writer: a canonical Film `film:tmdb:90` owns Letterboxd `new1`, and `publishSnapshot` admits it. `GET /api/watchlist` identifies the member and leaves it unknown (`scheduleKnown: false`, no shows) while the verified Discovery target has no slot. A terminal fast tick answers `stopped` and the route stays unknown. A runnable fast tick creates one Workflow instance and still does not assign the slot. The guarded replay then assigns the exact channel and start, and the same route shows that one show. The route writes nothing. This is not time after a Sync and not SLA proof.

## Not covered (still open)

- **The replay lap rest.** It lives inside a chunk; the contrast of a runnable chunk under `replayResting`, and an admission immediately after a completed lap, are not exercised.
- **The replay lap rest.** It lives inside a chunk; the contrast of a runnable chunk under `replayResting`, and an admission immediately after a completed lap, are not exercised.
- **Branch 3 (unverified)** and a real chunk with the resolver, the real runner output, latency and SLA-breach visibility, the lost wake. A harness with an advancing clock reproduces the structural barrier; it is not production latency and not SLA proof.
- No concept is proposed here. The barrier in result 2 is the evidence a later reuse-first brief on ADR 0142 and ADR 0174 would start from (no new writer or scheduler).
