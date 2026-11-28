# AIR-697: verified-but-unassigned branch, offline with the real authority, read model and recovery plan

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline (sqlite stand-ins, no network, no Cloudflare, no production). Test: `tests/discovery-air697-readiness-clock.mjs`. It follows [the target eligibility reading](air-697-discovery-target-eligibility-2026-11-28.md) and covers **branch 2 only**. It reproduces known barriers; it is **not** a production latency measurement and not SLA proof.

## What the test runs

Real Discovery authority (`replayUnassignedSlots`, `upsertAdmissions`, `writeDecisionDelta`), real `PublishedEpg.readCompletedProgramme`, real `composeWatchlist`, and the real `fastRecoveryPlan` of the built Worker with an explicit clock. Nothing is seeded that a Watchlist-only path would not have: the verified decision exists (Discovery verified the broadcast earlier), the catalog Film `tmdb_<id>` and the slot row do not, and the Watchlist admission does not create them.

## Results

1. **Verified is not assigned.** With the decision stored and no slot row, the completed programme gives the card `scheduleKnown:false` and no shows (unknown, not an empty fact).
2. **No target record yet.** The guarded replay assigns nothing and counts `film_absent`; the decision is kept; nothing is written; the card stays unknown.
3. **Replay once Discovery's own record exists.** After `upsertAdmissions` for `tmdb_<id>`, the replay assigns exactly one `basis='discovery'` row with no TMDB call, the read-time join shows it by trusted TMDB id (`joined`), the EPG generation does not move, and a second replay writes nothing.
4. **Scheduler barrier with an explicit clock.** A Workflow record stopped with `complete` or `backlog_empty` makes `fastRecoveryPlan` a no-op at +2 min, +30 min, +6 h and +24 h: the fast tick never starts the replay that step 3 needs. A non-terminal stop with a due recovery is delegated, so the barrier is the terminal state, not the clock.

## Not covered (still open)

- **Who runs the replay after a terminal stop.** The test shows the fast tick does not; which existing path (the hourly reconcile, a new EPG generation, a later chunk) does, and when, is not reproduced. The 30-minute replay lap rest lives inside a chunk and is not exercised here.
- **Branch 3 (unverified observation)**, a real chunk with the resolver and TMDB fixtures, the real runner output, the Watchlist route, latency and SLA-breach visibility, and the lost wake.
- No concept is proposed. If the next step shows no existing path starts the replay within 10 minutes, a reuse-first brief on ADR 0142 and ADR 0174 follows, with no new writer or scheduler.
