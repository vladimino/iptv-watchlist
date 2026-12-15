# AIR-951: legacy Ratings monitor stream retired under Letterboxd authority (2026-12-15)

## Observed (UTC, from the card record)

- Telegram «Проблема снята · Оценки», key `ratings_stalled`, opened 18:00Z, cleared 22:00Z while the Letterboxd Ratings run had ended `error/blocked` (challenge) at 21:31Z.
- Mechanism (code): `collect` read both `RatingsOrchestration.readModel` and `LetterboxdSync.readModel`; the legacy model derives `healthy` while `lastStepAt` is within two hours even when `done=false`; `planAlerts` sends a recovery whenever a previously sent key disappears.
- This is a monitor-semantics defect, not data recovery. Upstream challenge cause remains INCONCLUSIVE (separate open part of AIR-951).

## Change

`evaluateRatings(..., {superseded})` raises nothing while `ratingsSuperseded(facts.letterboxd)` (readable, `mode === 'cloudflare'`). `evaluateAll` returns `retiredKeys`; `planAlerts(..., {retiredKeys})` drops such persisted keys without a recovery message. Unreadable/switching/absent Letterboxd facts leave the legacy stream active.

## Tests

`node tests/monitor-policy.mjs` (section 5b), `tests/monitor-*.mjs`, `npm run build`. No production writes, forced ticks or notifications; natural Monitor tick and the 16 Dec 04:30 Madrid slot remain the acceptance.
