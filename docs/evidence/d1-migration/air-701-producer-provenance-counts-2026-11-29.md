# AIR-701: Producer Driver accepts D13 provenance counts (2026-11-29 UTC)

Offline evidence only; it is not a production RCA.

- Defect: `applyEpgUnits` returns `counts.provenance` (structured object, ADR 0214 D13) while `interpretApply` required every `counts` value to be a non-negative integer, so a valid reply stopped the pass with `canonical_producer_invalid` under provenance `enforce`.
- Fix (validation slice): `interpretApply` separates `counts.provenance` and validates it strictly against the D13 vocabulary (metric names of `provenanceCounts`, seven refusal reasons, safe non-negative integers; unknown or reserved keys and provenance beside `already` are `canonical_producer_invalid`). Outcome counters keep the exactly-one-outcome rule. The driver ignores the metrics: no aggregation, no storage.
- Real-applier regression, `tests/canonical-producer-driver.mjs` block 8d: the default `applyEpgUnits` through `runEpgProducerPass` on the real migration chain with the receipt baseline.
  - off, enforce and hold (no observe mode exists);
  - enforce applies a real replacement with history; the captured real reply holds a nested provenance object that the old integer-only rule rejects; the pass completes with source = applied generation and `readCanonicalFreshness` is `current`;
  - the same run and generation again returns `already_complete`, the applier is not called, receipts and revisions are identical;
  - a pass stopped at a durable boundary resumes with the same pass and does not apply the earlier unit twice;
  - a real refusal-only noop (declared write attributes the runtime, EPG value refused, `attributed_kept` measured): no receipt, no mutation, pass current;
  - malformed provenance injected after the real applier is fault injection, not a naturally malformed reply, and fails closed.
- Block 8c: scripted shape tests, supplemental.
- Not delivered: durable, replay-safe D13 accounting (writer-commit/cursor-commit gap, retry and reconcile consumers, outcome and admin surface). It needs an owner scope decision and a separate tracked design.
- Not changed: schema, flags, retry or recovery classes, the stopped generation, production.
