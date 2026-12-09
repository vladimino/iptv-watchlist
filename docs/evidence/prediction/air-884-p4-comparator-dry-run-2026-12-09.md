# AIR-884: D1-native Predictions P4, comparator and dry-run reconciler (offline evidence, 9 Dec 2026)

Captured 9 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in. No production read or write, no D1 or R2 mutation, no schema apply, no model, TMDB, sync or discovery call, no Task, flag, Access, lease reset, backfill, baseline or cutover. Scope: node P4 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (sections 2, 8, 9, 15, 16), card [AIR-884](https://trello.com/c/kYt5PxuU). Delivered **dormant**: `src/film-prediction-reconciler.js`, contract in the [reference](../../reference/data/film-prediction-reconciler.md).

## What was shown (`tests/film-prediction-reconciler.mjs`)

| Obligation | Result |
| --- | --- |
| P0 comparator and identity cases on the real code | An adapter over `compareCandidates` and `reconcileHolders` (not the oracle) passes every `comparator:*` and `identity:*` case of the P0 harness, with zero `not_delivered` among them |
| N-candidate permutations | Every permutation of three 4-5 candidate sets (verified-dominance, incomparable maxima, stale and unproven mixes, a second class) gives byte-identical results; 300 seeded random sets of 1 to 7 candidates are order-invariant and agree with the P0 oracle on outcome, chosen version and every lineage reason |
| Dominance, equivalence, incomparable, conflict | Strict partial order over the whole set; equal-outcome maxima are `operational_tie` with the lowest canonical hash; material disagreement (including `legacy` maxima and a zero denominator) is C3a |
| No timestamp or stored-assessment winner | Different `generatedAt`, text length and a stored `confidenceAssessment` on the candidate or its fingerprint change nothing; the vector is recomputed from the evidence map; a throwing assessor makes the map `legacy` |
| Invalid or missing evidence | Malformed candidate, duplicate id or absent assessor throw typed errors; no integrity proof, a missing bound generation, a hash mismatch or a foreign Film is `unproven`; a missing compatibility verdict makes the Film `unavailable` (nothing chosen) |
| Same content, new generation | One body under two holder spellings and two generation occurrences: one chosen version bound to its original generation, both occurrences kept, 1 content row |
| Redirect, stale owner, fences | A retired Film with a survivor resolves to the survivor; a holder resolving to another Film is `fenced:other_film`; a throwing resolver fences, never crashes; fenced holders adopt and generate nothing |
| Control-state mapping | Equal retry records of two spellings collapse (all source keys kept); differing ones are `ambiguous` with every source; fenced keys map to nothing; input order is irrelevant |
| Isolation, bounds, reproducibility | Report keys are identical for 20 and 2000 Films; a lazy async source holds one Film at a time; a malformed Film is `unavailable` without changing the others' counts; the manifest digest is reproducible and one changed Film changes it |
| Real 0064 schema | Two versions committed through the P2 repository; integrity verified against the stored payload with the repository's identity formula; the reconciler's rows (2 prediction and 2 fingerprint) are accepted by `recordReconciliation` under the real foreign keys and checks, replay writes nothing, versions are untouched |
| Dormant | No file of `src/`, `scripts/` or `public/` and not `build.mjs` names the module; its only imports are the canonical JSON and SHA-256 helpers |

Dry-run classifications are reported on fixtures only; there is no corpus of production holders in this card.

## Limits and not claimed

- Offline conformance only. Nothing is claimed about production holders: the number of genuine conflicts is not estimated here (ADR 0245 section 9); that needs the P8 shadow run, which is L3 and owner-gated.
- The compatibility verdict (ADR 0035, active profile and contract) and the comparability class are inputs of the caller; P8 must supply them. A missing one is `unavailable`, never defaulted.
- I1 (a zero applicable denominator blocks dominance) is the P0 oracle's reading of ADR 0245 step 4 and is kept; a reviewer who reads it differently changes both.
- Not delivered, by design: backfill, baseline, any writer or caller, cutover, the Film merge lifecycle. AIR-748 and PR #1222 stay held; every production operation is untouched.
