# AIR-915: Personal D1 G5 final (offline), 21 Dec 2026

**Verdict:** Offline code retirement of the live `ratings_domain_authority.generation` compat bump and adoption of the I6b handover, ZIP and view-index exits. No production D1/R2 write, flag, Task, Access, schema apply, import, cutover, freeze, catch-up or physical deletion.

**Used by:** [AIR-915](https://trello.com/c/T6a99GLW), [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) G5.

## Scope delivered

After Stages A, B and C G5 (AIR-905, AIR-909, AIR-914) and I6b (AIR-843):

- Live Personal writers (`personal-facts`, `personal-control`, Stage A/B/C routes, merge/split) no longer bump `ratings_domain_authority.generation`. An explicit `compatBump:true` remains only on the fact/control writers for tests of the retired path.
- After Stage C is open, handover status and the combined fence skip `ratings_document`, pin I5b executor/orchestration/current-run revs, and assert ratings `d1`/`open` without generation. A fact write does not trip the fence; a control rev change does.
- After Stage A is open, the archive ZIP preview uses `capturePreview` / `checkPreviewToken` (`personal_facts_revision` / `personal_stage_generation`) instead of the ratings generation pin.
- After Stage A is open, `viewIndexD1Version` omits leftover `r`. COUNT+SUM(rev) is still not a token (reassignment collision unchanged).
- `src/personal-consumer-exits.js` is in the Worker bundle.
- G3 cutover packages keep their one-time flip bump SQL.

Out of scope: physical DROP/DELETE of `ratings_view` / `ratings_document` and shared R2 objects; D1 apply; producers; flags; freeze; catch-up; held AIR-649/651 dispositions.

## Tests

`tests/personal-g5-final.mjs`, `tests/personal-consumer-exits.mjs`, plus updates to facts-writer, guards, reassignment, Stage A/B retirement and control tests; also `personal-stage-c-route`, `letterboxd-archive-preview`, `get-write-audit`, `test-classification`, and `npm run build`. No production observation.

## Production

None. A deploy of this code is inert until the relevant stage markers are already open; it authorizes no live write. Rollback is a code revert and restores no document authority.
