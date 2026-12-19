# AIR-764 G8: record-backed credits basis and the P5 prefilter (offline, 2026-12-19)

Scope: bounded offline evidence and two inert exports. No production read or write, migration, flag or cutover. G8 stays OPEN and `person_reader.ready` stays false. `basis_version`, persisted bases, the queue and the regeneration policy are unchanged.

## Question

The previous slice left open whether a future canonical-mode write can keep the v1 `role:id` grammar without reinterpreting a legacy token (holder id versus record id), across mode, merge, split and rollback.


## Finding

`recordBackedCredits(raw, holders)` in `src/prediction-model-input.js` is a pure candidate: each token is the permanent record id of the record that won its holder in ADR 0236 decision 1 order (a legacy-source record outranks the others), roles lexical, deduplicated per holder and role. Migration 0058 keeps `record_id` permanent, so the grammar and meaning of a v1 token do not change and no holder id is written as a token. Within canonical mode this is compatible across merge and split. Compatibility ACROSS modes (rollback) is NOT demonstrated and stays OPEN.

Canonical-mode cases (real schema, real `mergePersons` and `splitPerson`, `tests/prediction-credits-record-basis.mjs`; the fixture credit records are not the legacy `film_person_credit` table):

| Case | Result |
| --- | --- |
| No two records of one human in a role | record-backed signature equals the record-level fixture signature |
| Token written before a bridge merge | `same` after the merge (identity regrouping) |
| Record-backed signature after the merge | the duplicate record collapses to the winning record, `same` |
| Collapsed signature after a split | `changed`, the separated record is a distinct holder again |
| Pre-merge signature after the split | `same` |

Rollback observation (real dual-written writers and the actual legacy reader, `tests/prediction-model-input.mjs`): a mixed cast with two actor records of one human reads as `actor:92-0|actor:92-1|actor:tmdb_actor/92|director:92d` from the legacy reader. After the real merge the canonical candidate is `actor:92-0|actor:92-1|director:92d`, same under the canonical comparator, and the legacy table is not changed by the merge. After the authority flips back, the legacy reader still carries both records. A raw v1 string comparison across the two modes therefore reports a difference for a group that did not change. That is a FALSE difference (a spurious refresh), not accepted compatibility, and a raw equality in either direction is not a proof. The canonical comparator returns `not_applicable` in legacy mode and claims no verdict. The integration slice needs a mode-aware proof or a typed `unknown` for a cross-mode comparison, and must not authorize raw equality or inequality across modes. No concrete counterexample to representing the provenance was found; the open part is the legacy-mode read of a canonical candidate.

## P5 prefilter

`basisSql()` of `src/film-prediction-selection.js` is exported unchanged for the test. For both basis owners (version `b`, generation `gb`) the test enumerates stored and current credits states (present with equal or different signature, missing, unknown, NULL) and compares the SQL predicates with the ground truth: an unproven state on either side is neither `same` nor `changed`, so a canonical Film with an unproven current credits state stays a candidate for the residual proof (`compareStoredCreditsBasis`, no catalog scan).

## Still open

Rollback (cross-mode) compatibility, wiring the comparator and the record-backed basis into the reader (P3), the selection and the start, validate and submit guards (P6), the observed-baseline rule (P10) and the bundled regression. The synthetic cases here are fixtures, not production counts.
