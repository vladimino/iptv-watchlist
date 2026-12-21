# AIR-764 G8: mode-aware proof wired into P3, P5, P6 and P10 (offline, 2026-12-19)

Scope: bounded offline wiring of the accepted comparison rule and the merged `legacyCompatibleCredits` form. No production read or write, schema, `basis_version`, persisted-base rewrite, queue, regeneration, flag or cutover change. G8 stays OPEN and `person_reader.ready` stays false. Canonical-only credits stay a typed unknown. Owner options (a), (b) and (c) are not decided. `legacyCompatibleCredits` is not claimed to be the only persistable form.

## What is wired

- **P3** `readModelInputs` in canonical mode builds model names from effective holders through `displayPersonNames` and persists the legacy-compatible `credits_signature`. A dual-written Film is `ready` and committable, with usable holder names. On the official `film(6950)` fixture, native sibling `person:actor/6950-0` is held by `person:director/6950-0`, so the canonical actor list carries that holder name. A canonical-only credit is `unknown` (`canonical_only_credits`).
- **Comparison** `compareBasisProof`: legacy mode keeps the raw v1 string; canonical mode uses `compareStoredCreditsBasis` for any stored list. Unknown only when that proof is unavailable.
- **P5** both persisted owners: SQL `creditsCompare:'holder'` treats a present/present signature inequality as neither same nor changed; the residual holder proof then decides. An unchanged merged group is not refresh. A real edit is refresh. An unresolved witness stays a candidate. A same credits proof does not mark another unknown stored fact as fresh. `select` does not treat that candidate, or a Film whose current credits are unproven, as a proven empty frontier: the ending is `unknown`, not `exhausted`. Later proven work is still selected.
- **P6** start, stage review and submit pin with `compareBasisProof`.
- **P10** `observeBaseline` writes `observed_baseline` only and never `generated_with`.

## Actual reads (`tests/prediction-g8-mode-aware-wiring.mjs`)

On real dual-written data: legacy read, canonical mode, merge of two records of one human, post-switch basis persisted, rollback and actual legacy read. The unchanged merged group is same in every mode. A stored list that is string-unequal after regrouping is same under the holder proof and would be a false refresh under a raw compare. A real credit edit is changed in canonical mode and after rollback. An unresolved stored token is unknown for the version owner and for the generation owner. P5 `select` of that unresolved witness, and of a canonical-only current-credits Film, ends `unknown` rather than `exhausted`; a later proven missing Film is still selected. P6 start, hold and submit succeed on a canonical Film; after a merge the pin stays same when the live digest is used; an unresolved pin is stale. P10 writes `observed_baseline` in canonical mode. The built Worker bundle's `PredictionModelInput.readModelInputs` matches the module on a canonical Film.

## Still unproven

G8 acceptance, Person cutover, live `person_reader.ready`, production reads, the owner choice for canonical-only credits, P5 `diagnostics` residual (SQL remains an upper bound until the residual is applied on that aggregate), and a live P11 provider that supplies `creditsCompare:'holder'`.
