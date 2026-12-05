# Predictions P0 fixtures and regression harness (AIR-810)

Offline, deterministic fixtures for [ADR 0245](../../docs/adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) and a harness that later nodes P1 to P18 reuse. Evidence and coverage: [AIR-810 evidence](../../docs/evidence/prediction/air-810-p0-fixtures-and-harness-2026-12-05.md).

## Use

```js
import * as P0 from './prediction-p0/index.mjs';
const results = await P0.runCases(myAdapter, {only: id => id.startsWith('comparator:')});
```

- An adapter supplies capabilities; a case whose capability is missing reports `not_delivered`. Never replace a missing capability with a passing stub.
- `P0.oracleAdapter` passing proves fixture consistency only. A node proves its own behavior by writing an adapter that calls its code and getting the matching cases to `pass`.
- `P0.MATRIX` lists the 37 rows of ADR section 15 with the cases, delivery nodes and existing tests of each row. Moving a row from `target` to delivered is done by its node in the same PR.
- `P0.withMigratedDb`, `P0.queryPlan` and `P0.ResourceMeter` give a migrated sqlite D1 stand-in, an `EXPLAIN QUERY PLAN` reader and measured counters.

## Rules

- No clock, no random, no network. Time is `P0.T0`; randomness is `P0.rng(seed)`.
- No invented ceilings: assert relations between measured counters, or the accepted ADR numbers.
- A fixture change that alters `P0.fixtureDigest()` must be intended and visible in review.
- Tests: `node tests/prediction-p0-harness.mjs` (the harness itself) and `node tests/prediction-p0-existing-facts.mjs` (the current contract of `main`).
