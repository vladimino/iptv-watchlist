# AIR-772 stage 3: Producer fast recovery, offline proof (7 Dec 2026 UTC)

Scope: the stage 3 change set of [ADR 0238](../../adr/0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) (decisions 3 to 9). **Offline only.** No production read, manual run, flag, Scheduled Task, migration, reset, retry or backfill was performed, and none is granted by this note. The proven-new-schema state of production (0067 applied under AIR-873) is a precondition read from the AIR-772 handoff, not re-measured here.

## What the tests prove

| Claim | Test |
|---|---|
| Ladder 0/2/4/8/15 min plateau, strict parse, credit only for the same generation and pass, due function floors (lease, ladder, retry), unknown fact is no decision, epoch admission per schema state, proof-gated predicates per state, handoff admission | `tests/canonical-producer-admission.mjs` |
| 116 healthy hand-offs on the real Workflow path (epoch far past the former cap of 64, streak never opened, attempts 0); an uncredited streak past 5 attempts and 9 epochs is neither held by count nor bounded by epoch and is gated by the ladder; a genuine Retry-After is persisted and consumed by the next epoch CAS; one degradation and one recovery notice per streak, none per retry | `tests/canonical-producer-stage3-matrix.mjs` |
| Eligibility rules 1 to 11, idle tick with zero writes and at most 40 physical statements, recover and takeover through the existing CAS, revalidated ensure-successor, authority classes never fast-retried, old schema is a no-op, the worker starts the path as an independent promise on the existing tick and no cron entry changed | `tests/canonical-producer-fast-path.mjs` |
| Existing contracts re-pinned to the new semantics: the epoch cap no longer ends a hand-off on a new schema, the telemetry gate is the due function's `notBefore`, the new schema adds exactly one addressed run read to the hourly recover tick | `tests/canonical-producer-epoch-budget.mjs`, `canonical-producer-budget-boundaries.mjs`, `canonical-producer-budget.mjs`, `canonical-producer-telemetry.mjs`, `producer-chain-operator.mjs` |

## Limits

- Natural §2.6 and decision 9 evidence from real runs is still collected in parallel from the delivered stage 2 telemetry; this note contains none and asserts no latency target.
- The combined-tick subrequest, time and memory margin is asserted here only through the metered idle path (ceiling 40 statements) and the existing per-action budget tests; no platform number is assumed.
- Activation of the stage 3 behaviour stays gated as recorded in AIR-772; documentation and tests do not authorize a production operation.

## Review follow-up (HOLD review of 53723937)

- **Combined tick (measured, offline):** `tests/canonical-producer-combined-tick.mjs` drives the bundled worker `scheduled` handler with the fast cron against metered D1/R2. Producer idle plus Discovery: 11 D1 statements, 0 R2 operations. Largest recover plus revalidated create plus Discovery: 20 statements and 1 batch. Overlapping winner and loser pair: 42 statements and 2 batches. Subrequest margin stays above 9950 of the 10000 limit, and failure of either side does not stop the other. The Discovery fixture is the empty/no-record path, not a Discovery-heavy tick. The 50 MB heap figure of the pair is a harness artifact (a new vm per fire), not a Worker measurement. No wall-time CI gate was added.
- **Plan facts (P1-1):** the driver reports the acknowledged open/resume/replay row before any late return; the Workflow test alternates plans A/B over six epochs and stops `producer_no_progress` without a hand-off. Not individually covered by a real Workflow case: late return just after a replay open with prior receipt consumption, stable failed-only, receipt-only, rebase and lost-acknowledgement hand-offs (only the pure admission cases cover them).
- **Retry-After:** `stopChain` can carry a retry delay, but no typed retry constraint exists in the driver or its classification today, so nothing supplies one and none was fabricated.
- **Activation:** production already reports `ledgerSchema: new` after AIR-873 with the hold false, so deploying this code activates Stage 3. The ADR 0238 Stage-2 natural §2.6/Decision 9 evidence boundary before an active merge or deploy is not waived here; the sample gap is for the Controller to record.
- **Notices:** at-least-once; an observation lost between a durable commit and its log line is not recoverable from logs.
