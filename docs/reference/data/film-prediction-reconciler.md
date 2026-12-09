# Prediction comparator and dry-run reconciler (offline, node P4 of ADR 0245)

Module: `src/film-prediction-reconciler.js` ([AIR-884](https://trello.com/c/kYt5PxuU), [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) section 9 and the owner decisions C3 and C3a, Accepted). Inputs are the stored facts of the historical holders; outputs are a decision, a replayable explanation and the rows a later writer would store through the [relational repository](film-prediction-repository.md).

**Status: offline and dormant.** No Worker file, route, script, page, planner or runner imports the module (asserted by name over `src/`, `scripts/` and `public/` and by the build). It has no I/O: no D1, R2, network, model, clock or randomness. It is not a backfill, not a baseline and not a cutover; the L3 shadow backfill (P8) is a separate, owner-gated card that will call it.

## Comparator: `compareCandidates(candidates, {assess})`

N candidates of one proven Film, deterministic whatever the input order (processing in id order, sorted output). A candidate is one prediction version with the fingerprint generation it is bound to. The assessor is injected (`assessPredictionConfidence` is a Worker script, not a module).

1. **Integrity.** A candidate whose `integrity` is not `ok` (body hash mismatch, foreign Film, missing bound generation, unverified) is `unproven`, kept as evidence and never wins. `integrityOf` verifies the body hash with the canonical JSON identity of the repository.
2. **Compatible over stale.** Stale candidates are compared on quality only when no candidate is compatible; otherwise they become `stale_vs_compatible`. A stale-only winner keeps `refresh: true` and is never promoted.
3. **Classes.** `(fingerprintSchemaVersion, fingerprintPromptVersion, predictionPromptVersion, tasteProfileHash)`; quality is compared only inside one class.
4. **Quality vector**, recomputed from the bound fingerprint evidence map (a stored `confidenceAssessment` is ignored): status, level, the supported fraction by integer cross-multiplication, the count of supported dimensions, supported mechanics. A zero applicable denominator is not comparable on coverage and blocks dominance, so a `legacy` candidate never loses to an `evidenced` one by that component alone (interpretation point I1 of the P0 oracle).
5. **Declared tie-break** only among verified-equal candidates of one class: best reported source access, distinct reported sources, reported over missing or legacy assessment. `declaredEvidenceOf` reduces a stored assessment to that enum; model knowledge, metadata and a bare URL count as none. Recorded `declared`, never verified.
6. **Maxima** of the strict partial order. One maximum is chosen. Equal outcome (`predictedRating`, `probability4Plus`, `confidence`) among several is `operational_tie` (lowest canonical hash, then holder key, then id); the others are `reconciled_equivalent`. Material disagreement among incomparable maxima, including `legacy` or `insufficient` ones, is `unresolvable` (C3a): every maximum becomes `conflict_evidence` and the Film is an ordinary missing-work candidate.

No timestamp, text length, `predictedRating` or self-reported confidence decides anything. A malformed candidate or a missing assessor is a typed error, never a guess. Every record carries the comparator version and an explanation (step, class, vector, dominators).

## Dry run

- `reconcileHolders({film, holders}, {resolve, assess})`: every holder key resolves to exactly one proven `film.id` (a retired Film with a survivor resolves to the survivor) or is **fenced** (`identity_unproven`, `identity_conflict`, `not_a_film`, `retired_no_survivor`, `other_film` for a stale owner); a fenced holder is never reconciled, adopted or regenerated. Every historical prediction version and every generation occurrence gets exactly one record (`chosen`, `reconciled_*`, `stale_vs_compatible`, `conflict_evidence`, `unproven`, `unavailable`, `fenced:*`; generations `bound` or `lineage`), so parity is by version and by generation, never by holder or content hash alone. The pointer names the chosen version and the generation it was **originally** bound to. A candidate without its compatibility verdict or comparability class makes the Film `unavailable` (typed, nothing chosen).
- `reconciliationRowsOf(out)`: the exact rows for `recordReconciliation` (fenced holders have no row; they are reported). The module never writes.
- `mapControlRecords(entries, {resolve})`: retry or hold records, recovery intents and revision entries keyed by a historical key map to `film.id`; equal records of several spellings collapse and keep every source key, differing ones are `ambiguous` with every source (no timestamp-only winner), fenced keys map to nothing.
- `reconcileCorpus(films, {resolve, assess, onFilm})`: one Film at a time from an iterable or async iterable; a failure of one Film makes it `unavailable` and never touches another; the report holds counters and digests only (outcomes, classifications, exact counts by version and by generation schema, prompt and disposition, `unaccounted`, a reproducible `manifestDigest`).

Proof: [AIR-884 evidence](../../evidence/prediction/air-884-p4-comparator-dry-run-2026-12-09.md), `tests/film-prediction-reconciler.mjs`.
