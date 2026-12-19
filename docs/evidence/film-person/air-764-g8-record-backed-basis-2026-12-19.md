# AIR-764 G8: record-backed credits basis and the P5 prefilter (offline, 2026-12-19)

Scope: bounded offline evidence and two inert exports. No production read or write, migration, flag or cutover. G8 stays OPEN and `person_reader.ready` stays false. `basis_version`, persisted bases, the queue and the regeneration policy are unchanged.

## Question

The previous slice left open whether a future canonical-mode write can keep the v1 `role:id` grammar without reinterpreting a legacy token (holder id versus record id), across mode, merge, split and rollback.

## Finding

An unambiguous, compatible representation exists under the current contracts, so the earlier options (new basis version, schema change) are not needed for this question. `recordBackedCredits(raw, holders)` in `src/prediction-model-input.js` is a pure function: each token is the permanent record id of the record that won its holder in ADR 0236 decision 1 order (a legacy-source record outranks the others), roles lexical, deduplicated per holder and role. Migration 0058 keeps `record_id` permanent and equal to the legacy person id, so the grammar and meaning of a v1 token do not change; no holder id is ever written as a token.

Verified on the real schema with the real `mergePersons` and `splitPerson` (`tests/prediction-credits-record-basis.mjs`):

| Case | Result |
| --- | --- |
| No two records of one human in a role | record-backed signature equals the legacy v1 signature |
| Token written before a bridge merge | `same` after the merge (identity regrouping) |
| Record-backed signature after the merge | the duplicate record collapses to the winning record, `same` |
| Rollback: legacy string equality against the collapsed signature | differs, the safe direction (at most a spurious refresh, never a false `same`); a legacy-written token stays `same` under the canonical comparator |
| Collapsed signature after a split | `changed`, the separated record is a distinct holder again |
| Pre-merge signature after the split | `same` |

## P5 prefilter

`basisSql()` of `src/film-prediction-selection.js` is exported unchanged for the test. For both basis owners (version `b`, generation `gb`) the test enumerates stored and current credits states (present with equal or different signature, missing, unknown, NULL) and compares the SQL predicates with the ground truth: an unproven state on either side is neither `same` nor `changed`, so a canonical Film with an unproven current credits state stays a candidate for the residual proof (`compareStoredCreditsBasis`, no catalog scan).

## Still open

Wiring the comparator and the record-backed basis into the reader (P3), the selection and the start, validate and submit guards (P6), the observed-baseline rule (P10) and the bundled regression. The synthetic cases here are fixtures, not production counts.
