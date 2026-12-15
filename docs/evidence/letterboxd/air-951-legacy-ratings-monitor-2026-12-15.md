# AIR-951: legacy Ratings monitor stream retired under Letterboxd authority (2026-12-15)

## Observed (UTC, from the card record)

- Telegram «Проблема снята · Оценки», key `ratings_stalled`, opened 18:00Z, cleared 22:00Z while the Letterboxd Ratings run had ended `error/blocked` (challenge) at 21:31Z.
- Mechanism (code): `collect` read both `RatingsOrchestration.readModel` and `LetterboxdSync.readModel`; the legacy model derives `healthy` while `lastStepAt` is within two hours even when `done=false`; `planAlerts` sends a recovery whenever a previously sent key disappears.
- This is a monitor-semantics defect, not data recovery. Upstream challenge cause remains INCONCLUSIVE (separate open part of AIR-951).

## Change

`evaluateRatings(..., {superseded})` raises nothing while `ratingsSuperseded(facts.letterboxd)` (readable, `mode === 'cloudflare'`). `evaluateAll` returns `retiredKeys`; `planAlerts(..., {retiredKeys})` drops such persisted keys without a recovery message. Unreadable/switching/absent Letterboxd facts leave the legacy stream active.

## Tests

`node tests/monitor-policy.mjs` (section 5b), `tests/monitor-*.mjs`, `npm run build`. No production writes, forced ticks or notifications; natural Monitor tick and the 16 Dec 04:30 Madrid slot remain the acceptance.

## Stage 1 observability: sanitized Diary request evidence

The RCA of the repeated challenge is INCONCLUSIVE: existing telemetry counts cooldown decisions only and cannot separate an actual request from a guard, nor show the classifier origin. `LetterboxdDiary.syncHistory` now writes ONE Worker-log line per page decision, `{"event":"upstream_request","caller":"letterboxd-diary","endpoint":"diary_page","page","runId","step","latencyMs","sent","status","challenge","origin","coordinatorReason","retryAfter","outcome"}`:

- `sent:false,guard:"cooldown"` is a skipped request; `sent:true` is an actual fetch with its HTTP status.
- `origin` is the look that found a challenge (`status_or_header`, `header`, `body`, `early_200`, `late_200`); `retryAfter` is only the presence of the header.
- No URL, user name, header value, body or secret; no new durable store, request, probe, cooldown or schedule change.

Test: `node tests/letterboxd-diary.mjs` (assertion on the 403 challenge line). Read the lines at the next natural slot (16 Dec 04:30 Madrid) via the existing Observability read; Catalog Enrichment and Watchlist traffic counters are not yet instrumented and are not excluded as contributors.
