# ADR 0226: A producer chain stopped `producer_identity_unresolved` is restarted only after a proof, within the existing bounds

**Status:** Proposed  
**Original decision date:** pending Product Owner disposition  
**Recorded at:** 2026-11-28  
**Approval source:** not documented (the owner disposition is required before merge)  
**Related work:** [AIR-698](https://trello.com/c/8JP73qby), [PR #1104](https://github.com/vladimino/iptv-watchlist/pull/1104)  
**Supersedes:** None  
**Superseded by:** None (qualifies [ADR 0141](0141-producer-workflow-chain-protocol.md) D3R/I-24/T-39 and [ADR 0208](0208-producer-outcome-events-delivery-store.md) decision 3 for one code)

## Context

`fail_closed` stops are owner decisions: no automatic restart, `recovery: owner` in the stop outcome, not "open" for the operator and the membership switch gate. A stop `producer_identity_unresolved` (a Letterboxd id with neither a trusted claim nor an existing Film) is different in one respect: it is caused by missing input that the system itself later supplies (identity admission), and the chain never resumed, although the same (P,g) became resolvable.

## Decision

1. `producer_identity_unresolved` stays `fail_closed` and stays a critical Monitor issue. It becomes **conditionally, proof-gated automatically restartable**; no other identity code (`ambiguous`, `redirect_chain`, `bounded`, `unreadable`) changes.
2. The hourly reconcile restarts such a chain only when a fresh read-only `acquireSealedSnapshot` of exactly the same published (P,g) resolves every listed id, membership is read as `sync` (ADR 0203; legacy or unreadable mode is a wait) and the restart passes the existing fences. The restart is the existing `restart` (new epoch, marker fence, authority pin, revision CAS); the terminal Workflow instance id is never reused.
3. Bounds: it consumes one `recovery_attempts` of `CHAIN_RECOVERY_ATTEMPT_CAP` and respects `CHAIN_EPOCH_CAP`; at either cap the result is `held` with no create. No counter is reset. The elapsed-time `CHAIN_RECOVERY_WINDOW_MS` is **not** applied to this code, because the restart needs new evidence, not elapsed time; the attempt and epoch caps are its only bound.
4. Consumers use one policy: `stopRecovery` records `eligible` (or `owner` at a cap) for NEW stops with this code; the operator/switch-gate "open chain" predicates count such a stop as open while the caps allow; the Monitor and Telegram text say it resumes only after the identity is resolved. Historical stop outcomes are immutable and stay `owner`. A persisted `held` outcome exists only when the stop row was `eligible`; at a cap the reconcile returns `held` without it for an `owner` stop. All consumers share one definition of the bound (`proofGatedRecoverable` / `PROOF_GATED_OPEN_SQL`).

Not decided: other stop codes, partial-plan recovery (AIR-699), serving SLA (AIR-697), any production operation. Merging does not itself restart production; the first natural tick after deploy may, and that activation needs its own owner GO.

**Owner choice inside this decision:** the elapsed-time recovery window (24 h) is deliberately not applied to this code (point 3). The alternative is to apply it as for `transient` (a chain unresolved for more than 24 h would then need an owner action even after the identity resolves). Recommendation: no window, because the restart needs new proof and the attempt and epoch caps already bound it.

## Alternatives considered

- Keep the stop terminal and require an owner action per occurrence: rejected by the card as an unrecoverable, silent stall.
- Time-based retry as for `transient`: rejected, it would retry blindly with no new evidence.
- A new scheduler, flag or operator restart: not needed; the hourly reconcile already exists.

## Consequences

One narrow exception to the fail_closed contract; one more predicate branch shared by three consumers (chain operator, switch gate, events) that tests keep in agreement. A flapping identity is bounded by the attempt cap.

## Recovery and migration boundary

Code only; no schema, data, flag or Task change. Reverting code does not revert receipts, Film rows or outcome rows.

## Evidence

- **Original decision:** pending owner
- **Implementation:** [PR #1104](https://github.com/vladimino/iptv-watchlist/pull/1104)
- **Dated verification:** not recorded (offline tests only)
- **Uncertainty:** natural-run behaviour on production

## Follow-ups

Per-film isolation and partial-plan recovery: separate cards.
