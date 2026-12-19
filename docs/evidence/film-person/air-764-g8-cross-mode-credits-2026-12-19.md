# AIR-764 G8: cross-mode credits comparison and the persistable form (offline, 2026-12-19)

Scope: bounded offline evidence and one inert pure function. No production read or write, schema, `basis_version`, persisted basis, queue, regeneration, flag or cutover change. G8 stays OPEN and `person_reader.ready` stays false.

## What the durable facts allow

- `canonical_person_authority` is one row (mode, generation, updated_at): no transition history, so a stored basis cannot be dated against mode windows after a rollback.
- `film_prediction_basis` has no origin column; `credits_people_version` is a documented diagnostic and is not reinterpreted.
- The real Film and Person writers keep dual-writing `film_person_credit` in canonical mode, so the actual legacy reader works after a rollback and sees every record the legacy table carries.
- A v1 token is a permanent record id in both modes (0058).

Consequently the origin mode of a stored token list is unknowable, and the comparison must be sound for any stored list.

## Comparison rule per current mode

| Current mode | Stored basis | Verdict |
| --- | --- | --- |
| canonical | any record-token list | holder-level `compareStoredCreditsBasis` (identity regrouping `same`, proven add, remove or reorder `changed`, unproved `unknown`) |
| legacy | list in the legacy-compatible form (below) | raw string: equal is `same`, unequal is a proven record-level change, exactly as in legacy mode today |
| legacy | a winner-collapsed list | would give a false difference: therefore this form must never be persisted |

## Persistable canonical form

`legacyCompatibleCredits(raw, holders)` in `src/prediction-model-input.js` (pure, inert): the tokens are the record ids of the credit records the legacy reader also reads (source `legacy`), uncollapsed, in the legacy (role, ordinal) order, so the string is byte-identical to the legacy reader's for the same Film. It is an exact fingerprint of the model input only when the effective holders are exactly the holders of those records; a canonical-only credit (a record the legacy table does not carry) makes it `unknown` (`canonical_only_credits`). `recordBackedCredits` (winner-collapsed) is documented as not persistable.

## Timeline on real dual-written data (`tests/prediction-model-input.mjs`)

Actual legacy read of a mixed cast with two actor records of one human, then canonical mode and a real bridge merge, candidate equals the legacy read byte for byte, canonical compare `same`, rollback and legacy read equals the candidate (no false refresh). A real credit edit in canonical mode is `changed` in canonical mode and a differing string in legacy mode after rollback (a proven change, no false same). A canonical-only credit gives a typed `unknown`, never a signature that omits it.

## Open: one material choice for the owner

Films whose effective credits include a canonical-only record have no exact legacy-compatible fingerprint. Under the current contracts their credits basis is `unknown` (not committable, and credits-driven refresh is not available for them; other independent refresh reasons stay). Options: (a) accept `unknown` for those Films, no write and no schema change; (b) a new basis version that fingerprints the canonical set; (c) make the legacy table carry those records. Impact: how many Films carry a canonical-only credit is not measured here (no production read); the fixtures are synthetic. Not decided in this slice.

Still open: wiring into the reader (P3), selection and guards (P6, P10), the actual canonical provider and bundled regression, and the persisted write.
