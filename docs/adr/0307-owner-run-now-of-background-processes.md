# ADR 0307: the owner's «Запустить сейчас» makes the scheduled call once

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2325#issuecomment-8079456049  
**Related work:** the pull request of this change; [ADR 0303](0303-owner-pause-of-background-work.md)  
**Supersedes:** None  
**Superseded by:** None

## Context

The owner asked for a «Запустить сейчас» action for every background process. No working owner start existed: the old `/api/sync/start` is fenced since the Cloudflare executor took over. Every process already has a scheduled entry point with its own admission, lease, cooldown and budget.

## Decision

- `POST /api/admin/background/run {process}` (same owner guards as the pause write) calls **the function the schedule calls**, once. No force flag, no reset of a slot, day, week, cooldown, quarantine or budget.
- Processes: `epg`, `discovery`, `letterboxd`, `enrichment`, `people`, `producer`, `posters`, `notifications`. `predictions` answers `external_runner`: they are computed by external ChatGPT Scheduled Tasks and the server cannot start them.
- The owner's pause (ADR 0303) is read first and holds the button; an unread pause holds it too. This button starts scheduled work, so it is not one of the hand-started jobs that ADR 0303 keeps running under a pause.
- A durable claim in the existing table `projection_run` (row `owner_run:<process>`, no migration) stops two presses running together and answers a repeat within one minute (ten for posters and notifications) without running anything. A claim left by a dead request expires after ten minutes.
- The answer is one closed outcome code with a plain sentence. Nothing is retried by the endpoint; the Letterboxd tick's 30 s and 90 s in-process retry pauses are not held open inside a request.

Delivered by the change: the server action. Not delivered: a button on a page; deployment and production verification.

## Alternatives considered

Not documented.

## Consequences

A press costs the pause read, the claim, one scheduled pass and the release. Work that is complete for its period (today's guide, the current Letterboxd slot, this week's posters) answers `already_done` or `not_due` and is not repeated. The claim does not cover the schedule itself: a press at the moment a cron fires relies on that path's own lease or compare-and-swap. The weekly posters run saves its checkpoint only at the end, so a press at 03:24 UTC can repeat its TMDB requests while the second save is refused.

## Recovery and migration boundary

No schema change. A Worker rollback removes the route; the claim rows are ignored.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2325#issuecomment-8079456049
- **Implementation:** the pull request of this change
- **Dated verification:** offline tests only (`tests/background-run.mjs`)
- **Uncertainty:** duration of a synchronous posters or notifications pass started from a request is not measured in production.

## Follow-ups

Buttons on the admin pages.
