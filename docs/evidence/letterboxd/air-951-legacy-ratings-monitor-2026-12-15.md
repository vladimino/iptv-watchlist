# AIR-951: legacy Ratings monitor stream retired under Letterboxd authority (2026-12-15)

## Observed (UTC, from the card record)

- Telegram «Проблема снята · Оценки», key `ratings_stalled`, opened 18:00Z, cleared 22:00Z while the Letterboxd Ratings run had ended `error/blocked` (challenge) at 21:31Z.
- Mechanism (code): `collect` read both `RatingsOrchestration.readModel` and `LetterboxdSync.readModel`; the legacy model derives `healthy` while `lastStepAt` is within two hours even when `done=false`; `planAlerts` sends a recovery whenever a previously sent key disappears.
- This is a monitor-semantics defect, not data recovery. Upstream challenge cause remains INCONCLUSIVE (separate open part of AIR-951).

## Change

`evaluateRatings(..., {superseded})` raises nothing while `ratingsSuperseded(facts.letterboxd)` (readable, `mode === 'cloudflare'`). `evaluateAll` returns `retiredKeys`; `planAlerts(..., {retiredKeys})` drops such persisted keys without a recovery message. Unreadable/switching/absent Letterboxd facts leave the legacy stream active.

## Tests

`node tests/monitor-policy.mjs` (section 5b), `tests/monitor-*.mjs`, `npm run build`. No production writes, forced ticks or notifications; natural Monitor tick and the 16 Dec 04:30 Madrid slot remain the acceptance.

## Review corrections (Controller HOLD on 4b5c930)

- P1.1: retired keys are also reconciled in the outbox (`src/monitor.js`), so a queued legacy alert or recovery is never delivered; the superseded stream is removed from the current streams and exposed as `legacy.ratings.authoritative:false`.
- P1.2: open Letterboxd source incidents are carried through unreadable/switching/both-failed/rate_limited/unknown/stale snapshots and recover once on newer validated own-source success; an open legacy incident is held while the authority is unconfirmed. Real `Monitor.run` fixture: `tests/monitor-letterboxd-authority.mjs`.
- P1.3: one receipt per Diary page decision at the fetch boundary (see the runbook), fixtures in `tests/letterboxd-diary.mjs` for success, 403 header challenge, plain 403, 429 with retry-after, 200 body/parser challenge and header challenge (coordinated), unrecognized page, network, timeout, body failure and cooldown skip.

## Stage 1 observability

The RCA of the repeated challenge is INCONCLUSIVE: existing telemetry counts cooldown decisions only. The receipt is the bounded evidence to read at the next natural slot (16 Dec 04:30 Madrid) via the existing Observability read. Catalog Enrichment and Watchlist traffic are not instrumented and are not excluded as contributors.

## Follow-up (16 Dec 2026): central traffic counters

The coordinator now logs `upstream_traffic` for Letterboxd-scope invocations of callers other than the Diary (which has its exact `upstream_request` receipt); the unit is one coordinator (callers create them per request or round), so lines are per-coordinator evidence, not run totals; a missing line is unknown or truncated, not zero; it records an invocation, not wire transmission, and `2xx` is an HTTP class, not a validated page. This narrows the Watchlist/Catalog instrumentation gap. Test: `node tests/upstream-cooldown.mjs`. Contributors to the challenge are still not identified; the RCA remains INCONCLUSIVE.
