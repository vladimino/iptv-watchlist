# AIR-701: Producer Driver accepts D13 provenance counts (2026-11-29 UTC)

Offline evidence only; it is not a production RCA.

- Defect: `applyEpgUnits` returns `counts.provenance` (structured object, ADR 0214 D13) while `interpretApply` required every `counts` value to be a non-negative integer, so a valid reply stopped the pass with `canonical_producer_invalid` under provenance `enforce`.
- Fix: `interpretApply` separates `counts.provenance`, validates it strictly and returns it beside the outcome; outcome counters keep the exactly-one-outcome rule. Malformed provenance, unknown keys and contradictory outcomes still fail closed.
- Regression: `tests/canonical-producer-driver.mjs` block 8c (applied, noop, kept; malformed shapes; aggregation across slices (scripted appliers, not the real applier); stop on malformed provenance).
- Not changed: schema, flags, retry/recovery classes, durable storage of the metrics.

- Real-applier regression: block 8d of `tests/canonical-producer-driver.mjs` runs the default `applyEpgUnits` through `runEpgProducerPass` on the real migration chain with the receipt baseline, in modes off, enforce and hold (there is no observe mode). It asserts a complete pass with exact source = applied generation, real receipts, no duplicate receipt on replay of the same pass, a nested real reply that the old integer-only rule rejects, and fail-closed on malformed provenance from the real applier. A refusal-only verified noop through the driver is not yet covered there (the applier-level case is in `tests/canonical-epg-producer.mjs`).
- Still open: durable replay-safe D13 accounting (owner decision), a forced cap-flush regression.
