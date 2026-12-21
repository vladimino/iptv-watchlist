# AIR-764 G8: stored credits basis versus canonical credits (offline, 2026-12-19)

Scope: bounded offline implementation and evidence. No production read or write, no migration, no flag, no cutover. `person_reader.ready` stays false and gate G8 stays OPEN.

## Contract

`compareStoredCreditsBasis(env, filmId, stored)` in `src/prediction-model-input.js` is read-only and does not scan the catalog. A stored v1 `credits_signature` (`role:recordId|...` in lexical role then ordinal order, so actors before directors, as the actual legacy reader writes it) is parsed into record tokens. Each token is mapped through current `person_record` membership and `person_redirect` to a holder. Per role the holder sequence is deduplicated (first occurrence) and compared with the current effective sequence of `projectEffectiveCredits`. The raw legacy signature is never compared as a string with a holder signature.

| Result | Meaning |
| --- | --- |
| `same` | identity regrouping only: merge, redirect or id remap, a second record of one human in one role, a display-name change |
| `changed` | a proven add, remove or reorder in some role (detail per role) |
| `unknown` | unproven: historical record without membership, unresolved redirect, unknown or unparseable stored basis, a Film that is absent, a redirect source, conflicting or retired (`film_unproven`, proved by the same `resolveRedirects` and `catalogFilmIdentityProofs` the chunk reader uses, witnessed before and after: `identity_moved`), contradicting or moved membership or redirect path (`membership_moved`), `revision_moved` |
| `not_applicable` | Person mode is not `canonical` (rollback path stays on the legacy comparison) |

`unknown` is neither fresh nor stale. The mode and generation closure is checked before any `unknown` for a moved read, and a move throws `person_reader_moved`. The credit-row membership and the stored-token membership must agree where they overlap, the resolved redirect path is re-read and bound, and the Person writers' own revision bumps (merge, split) are the fence; no second cast scan.

## Matrix (`tests/prediction-credits-equivalence.mjs`, real schema, real `mergePersons` and `splitPerson`)

Unchanged; name-only change; bridge merge and its split; same-key merge (a holder in both roles); true remove, add and reorder; second source of the same holder (dedup); missing historical witness; unparseable and unknown stored basis; stored `missing` against a present cast; redirect cycle; mode flip, flip and back, Film revision write and membership move between reads; rollback to legacy and back. The pure rules are also covered without a database. A real writer (`mergePersons`) is interleaved between the two membership reads. The stored basis of the format oracle (`tests/prediction-model-input.mjs`) comes from the actual legacy `readModelInputs` and an actual `film_prediction_basis` row of migration 0064 on a mixed-role cast; the scratch-fixture signatures use the same actor-first order. Persisted `film_prediction_basis` rows are not written by the comparison.

## Open for owner decision (not implemented)

1. The reader still returns `unknown` (`canonical_signature_unresolved`) in canonical mode: wiring this comparison into the selection prefilter, `pinProblem` and the batch guards, and the SQL prefilter proof that `credits_state='unknown'` yields neither same nor changed for both basis owners, is the next slice.
2. Future canonical-mode writes of a v1 `credits_signature` would reuse the `role:id` token with a different identity (holder id instead of record id), which is ambiguous for rollback. Options: (a) keep canonical bases `unknown` and prove through this contract only; (b) a new basis version; (c) a schema change. This needs a material basis decision, so none is taken here. `basis_version`, the queue and the regeneration policy are unchanged.
3. Impact counts are synthetic fixtures only; no production census.
