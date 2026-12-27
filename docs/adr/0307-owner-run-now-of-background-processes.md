# ADR 0307: the owner's «Запустить сейчас» makes the scheduled call once

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2325#issuecomment-8079456049  
**Amendment 1:** Accepted 2026-12-26, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2346#issuecomment-8090787438): a pause holds the schedule, not the owner's run  
**Related work:** the pull request of this change; [ADR 0303](0303-owner-pause-of-background-work.md)  
**Supersedes:** None  
**Superseded by:** None

## Context

The owner asked for a «Запустить сейчас» action for every background process. No working owner start existed: the old `/api/sync/start` is fenced since the Cloudflare executor took over. Every process already has a scheduled entry point with its own admission, lease, cooldown and budget.

## Decision

- `POST /api/admin/background/run {process}` (same owner guards as the pause write) calls **the function the schedule calls**, once. No force flag, no reset of a slot, day, week, cooldown, quarantine or budget.
- Processes: `epg`, `discovery`, `letterboxd`, `enrichment`, `people`, `producer`, `posters`, `notifications`. `predictions` answers `external_runner`: they are computed by external ChatGPT Scheduled Tasks and the server cannot start them.
- The owner's pause (ADR 0303) is read first and holds the button; an unread pause holds it too. This button starts scheduled work, so it is not one of the hand-started jobs that ADR 0303 keeps running under a pause.
- A durable claim in the existing table `projection_run` (row `owner_run:<process>`, no migration) stops two presses running together and answers a repeat within one minute (ten for posters and notifications) without running anything. A claim left by a dead request expires after two minutes. The posters firing takes the same claim, and the button stands aside around it.
- The answer is one closed outcome code with a plain sentence. Nothing is retried by the endpoint: the Letterboxd tick gets one attempt. A posters press is time-boxed to fit a request and writes nothing when it could check nothing.

Delivered by the change: the server action. Not delivered: a button on a page; deployment and production verification.

## Alternatives considered

Not documented.

## Consequences

A press costs the pause read, the claim, one scheduled pass and the release. Work that is complete for its period (today's guide, the current Letterboxd slot, this week's posters) answers `already_done` or `not_due` and is not repeated. The claim covers the schedule only for posters; the other paths rely on their own lease or compare-and-swap. A request cancelled by the runtime after its grace period leaves the pass unfinished.

## Recovery and migration boundary

No schema change. A Worker rollback removes the route; the claim rows are ignored.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2325#issuecomment-8079456049
- **Implementation:** the pull request of this change
- **Dated verification:** offline tests only (`tests/background-run.mjs`)
- **Uncertainty:** duration of a synchronous posters or notifications pass started from a request is not measured in production.

## Follow-ups

Buttons on the admin pages.

## Amendment 1 (2026-12-26, AIR-1189): a pause holds the schedule, not the owner's run

**Status:** Accepted ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/2346#issuecomment-8090787438))

Owner: paused background work must not run automatically, and the owner must still be able to start it by hand right now.

- An owner pause of one process, and «stop all», hold scheduled and automatic execution only. This replaces the Decision bullet that the pause holds the button. An unread pause still refuses the press.
- The press runs that one process once and leaves the pause set. No schedule, kick or other process resumes because of it.
- A Workflow run started or woken by the press passes pause rows set before the press: a permit in `projection_run` names the instance, and a successor of that instance inherits it. A pause set after the press holds the run again.
- Claims, leases, cooldowns, budgets, quarantines and idempotency are unchanged.
- Not covered: Catalog Enrichment's own pause (ADR 0303 keeps it as that process's switch; it also stops people) and predictions.

## Amendment 2 (2026-12-27, AIR-816): there is no `posters` process

**Accepted** 2026-12-27 (owner decision: retire the old poster writer completely; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2437#issuecomment-8121196381)). Recorded in full in [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-the-old-poster-writer-is-retired).

The process list no longer has `posters`, and with it go its ten-minute repeat window, time box, `partial` and `schedule_soon` answers and the shared claim with the firing.
