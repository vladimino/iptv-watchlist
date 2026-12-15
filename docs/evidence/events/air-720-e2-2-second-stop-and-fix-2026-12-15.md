# AIR-720 E2.2: second scratch STOP and the statement-limit fix, 15 December 2026

Aggregates only: no keys, ids, bodies, SQL or credentials. Second attempt under the recorded owner GO of the [AIR-720 card](https://trello.com/c/yO6f8omz#comment-6b20f1f6e82f34e526ab042b) for [events-c2-e2-e3-envelopes.md](../../runbooks/events-c2-e2-e3-envelopes.md), after the [first failed measurement](air-720-e2-2-failed-measurement-2026-12-14.md). **Historical measurement, not runtime state; E2.2 is NOT accepted.**

## The second attempt

| Item | Value |
| --- | --- |
| Target | fresh scratch D1 `iptv-air703-scratch-2` (created and provisioned to schema 74, `d1`/1, empty, by the accepted E2.1a/E2.1b; 155 provisioning requests) |
| Result | exit 1, status `failed`, stopped at `harness`; 6 of 28 cases complete (all at 1,001 references), the same six as on 14 December |
| Totals | 125 requests (123 acknowledged SQL, 1 metadata, 1 refused), 632 statements, 42,562 bound values, 880,713 request bytes; provider `rows_read` / `rows_written` 160,883 / 9,047 (acknowledged responses only) |
| Maxima | attempted equal acknowledged: 52 statements in a request, 98 bound values in a statement, 95,623 request bytes |
| Failed dispatch | one write, 12 statements, 270 bound values, 6,696 bytes, HTTP 400, provider code 7500, category `sql_variable_limit`, outcome `rejected`, provider accounting unknown, attribution `candidate` |

The failed case is the 50-fill mutation (`1001 refs: 50 removed films rated in one atomic mutation`). The repetition at the same case shows the defect is deterministic, not a transient provider failure.

## Root cause

`existingPlan` of `src/event-record-store.js` wrote fills with `UPDATE event_ref ... FROM (SELECT ? AS role, ... UNION ALL SELECT ?,?,?,?,? ...) AS v` in groups of `FILLS_PER_STATEMENT` = 18, and checked settled values with the same pattern in groups of `CHECKS_PER_STATEMENT` = 30. D1 allows **at most 5 SELECT terms in one compound statement** and 100 bound parameters per statement ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/), page updated 20 Nov 2026). A rowset of 18 or 30 terms is over the compound limit although it stays under 100 bound parameters (92 for 18 fills). The provider message for too many terms and for too many variables maps to the same harness category `sql_variable_limit`, so the exact provider text of this attempt is not known; the cause is established by the limits, by an offline reproduction with the same limits (below) and by the failing width (the 1-fill mutation, a one-term rowset, was accepted; the 50-fill mutation, whose first group has 18 terms, was refused), not by a provider probe.

Offline reproduction (sqlite with `compound_select` 5 and `variable_number` 100): the original shape passes at 5 terms, fails at 6 and at 18 (`too many terms in compound SELECT`) with 92 bound values; the multi-row `VALUES` form passes at 18 with 92 bound values and at 30 for the settled check.

## Fix (offline)

- A bound rowset is now ONE multi-row `VALUES` list inside `(SELECT column1 AS role, ... FROM (VALUES (?,..),(?,..)))` (`valuesRowset`), which is not a compound SELECT. Group sizes (18 fills, 30 checks), the affected-row assertions, the revision CAS, the witness and the single atomic revision are unchanged; no scope or architecture change.
- The test stand-in `tests/d1-standin.mjs` gained `compoundSelect`, and the offline harness world (`scripts/events-staging-offline-world.mjs`) now runs with `maxBinds: 100` and `compoundSelect: 5`, so the rehearsal fails on the production refusal instead of passing on the CLI's laxer limits.
- New regression `tests/event-d1-statement-limits.mjs`: fills at 1, 5, 6, 17, 18, 19, 30, 31, 36, 50, 200 and 450, the settled subset, replay and a partial conflicting fill (whole batch refused, no revision moved), all under the real limits. Against the previous store it fails with `event_record_unavailable`.
- The harness failure token now separates `sql_compound_limit` from `sql_variable_limit` (`scripts/events-d1-http-env.mjs`).
- Neighbouring Event generators (`refStatement`, import and authority statements) use multi-row `VALUES` or single rows; no other compound rowset exists in the Events modules.

Offline rehearsal on the corrected stand-in: 28 of 28 cases, 1,457 requests, 21,400 statements, 1,835,316 bound values, 36,422,499 request bytes, maxima 56 / 98 / 96,839.

## Consequences

The scratch D1 databases `iptv-air703-scratch` and `iptv-air703-scratch-2` now hold partial measurement data and are retained untouched. A full 28-case provider measurement needs a fresh scratch and a new operation GO after this fix is delivered and reviewed.
