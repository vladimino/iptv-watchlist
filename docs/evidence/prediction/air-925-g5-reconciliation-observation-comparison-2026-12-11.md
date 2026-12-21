# AIR-925 input: G5 comparison of reconciliation observations (offline, read-only)

Date: 2026-12-11 (UTC). Status: **recommendation for the AIR-925 integration review; not a schema change, no migration, no product choice, no production read.** Produced as the distinct evidence deliverable requested in the independent Controller review of PR 1446 (round 3). Completion of this document does not close G5 or AIR-922.

## Question

`film_prediction_reconciliation` is keyed `(film_id, historical_key, version_ref)`, has no update path (`film_prediction_reconciliation_no_update` / `_no_delete` triggers in 0064) and no decision dimension. A later, different P4 decision for an already observed source (a formerly chosen record that is now lineage, an unproven record that is now chosen) therefore cannot be restated in that row. G1 currently stops such a plan (`plan_blocked: reconciliation_decision_changed`) and does not claim parity. Two candidate designs were compared against the real readers and constraints; a third (mutable row) is excluded because it contradicts the append-only contract of 0064.

## What the readers and constraints actually are (verified in the tree)

- The only code path that reads reconciliation rows is `readReconciliation` / `readCurrent` evidence (`src/film-prediction-repository.js`, paged by Film) and the keyed `reconciliationByKeys` read of the G1 writer. No reader derives a pointer, a current version or a prediction from `classification`; it is evidence and parity.
- The current disposition of a version is already carried by facts that are updated transactionally with the decision: the pointer (`film_prediction_pointer.version_id`, `current_fingerprint_generation_id`, state), the immutable lineage ledger (`film_prediction_lineage`: `superseded`, `conflict_evidence`, non-chosen classes with their reason) and, for fingerprint occurrences, `invalidated_at` (forward-only).
- Lineage is **not** a one-way door in SQL. `film_prediction_lineage_not_current` forbids inserting a lineage row for the *current* version, but nothing forbids moving the pointer onto a version that already has a lineage row (0064 has no pointer-side trigger besides `film_prediction_pointer_owner_fixed`). The refusal `lineage_conflict` in G1 is a writer rule that keeps the ledger honest (a version that is both current and "replaced" is contradictory for any reader that treats lineage as "no longer current"); it is not a claim that the schema forbids re-promotion.
- There is no lineage table for fingerprint occurrences; their disposition is derivable from the pointer's current generation and `invalidated_at`.

## Option A: immutable first observation plus derived latest disposition (current design)

The row records what was decided when the source was first observed. The latest disposition is derived, by indexed reads on the Film primary-key prefix: prediction record: `chosen_current` iff `pointer.version_id = version_id`, else the lineage row's reason if present, else the observed class; fingerprint record: current iff it is the pointer's current generation, invalidated iff `invalidated_at` is set, else retained.

- Cost: no schema change, no extra writes on a re-decision (the pointer/lineage writes already happen), compute-first. A closure or parity query joins the observation to the pointer and lineage for one Film (PK reads, no scan).
- Gap: an observed `unproven`/`lineage` row whose source later becomes the chosen one is not restated; a consumer that reads the stored `classification` alone is wrong. That is a documentation and reader contract (the column is first-observation evidence), and the G1 stop is then not needed for correctness of the derived disposition, only for the claim that the stored column equals the latest decision.
- Re-promotion of a lineage version needs one explicit rule (see below).

## Option B: append-only revisioned decision carrier (minimal)

A new table keyed `(film_id, historical_key, version_ref, decision_seq)` holding each decision, with the latest by max `decision_seq`.

- Cost: a numbered D1 migration (the chain rule applies), one more row and index writes per re-decision, a second authority that must be kept consistent with the pointer and lineage (a derived fact persisted), and a retirement plan for the old rows. It contradicts the compute-first principle unless Option A is shown insufficient.
- Benefit: the history of decisions is explicit rather than reconstructed from pointer movement and lineage timestamps.

## Recommendation (for AIR-925, no owner product choice implied)

Adopt **Option A** and make the reader contract explicit: reconciliation `classification` is first-observation evidence; the current disposition is derived from the pointer, the lineage ledger and `invalidated_at`. Add a derived-disposition parity query to the closure runbook. Then the G1 stop for a changed classification can become a reported, non-blocking `decisionChanged` once that parity query exists and is tested; until then the safe blocked-plan boundary stays. Option B is justified only if a concrete consumer needs the *history* of decisions rather than the latest one; none exists in the tree today.

Re-promotion (a lineage version becoming the winner again): the schema permits it, the ledger semantics ("no longer current") do not. Decide explicitly in AIR-925 whether re-promotion is a legitimate transition (then the lineage row must be superseded by an explicit, immutable "re-promoted" fact, which needs Option B-style history for lineage, not for reconciliation) or a hold. G1 keeps `lineage_conflict` as the safe default.

## Not proven

No production data was read; no counts of how often a re-decision occurs. The comparison is design and contract analysis against the real DDL and readers only.
