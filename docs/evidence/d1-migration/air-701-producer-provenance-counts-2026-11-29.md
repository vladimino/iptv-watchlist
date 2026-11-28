# AIR-701: Producer Driver accepts D13 provenance counts (2026-11-29 UTC)

Offline evidence only; it is not a production RCA.

- Defect: `applyEpgUnits` returns `counts.provenance` (structured object, ADR 0214 D13) while `interpretApply` required every `counts` value to be a non-negative integer, so a valid reply stopped the pass with `canonical_producer_invalid` under provenance `enforce`.
- Fix: `interpretApply` separates `counts.provenance`, validates it strictly and returns it beside the outcome; outcome counters keep the exactly-one-outcome rule. Malformed provenance, unknown keys and contradictory outcomes still fail closed.
- Regression: `tests/canonical-producer-driver.mjs` block 8c (applied, noop, kept; malformed shapes; aggregation across slices (scripted appliers, not the real applier); stop on malformed provenance).
- Not changed: schema, flags, retry/recovery classes, durable storage of the metrics.
- Outstanding: real-applier regression, durable replay-safe aggregation (needs an owner concept decision).
