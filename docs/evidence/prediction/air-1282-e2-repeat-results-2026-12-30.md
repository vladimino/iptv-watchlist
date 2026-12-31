# AIR-1282 E2: nine extra Film characteristics on 40 films (30 December 2026)

Repeat of experiment E2 of the research directive, on the same [40 films](air-1282-e3a-manifest-2026-12-30.md) as E3a and [E3b](air-1282-e3b-results-2026-12-30.md) ([AIR-1282](https://trello.com/c/dof8QdSQ)). The Product Owner approved a reduced version on 30 December 2026, with a budget of $0.35. Aggregates only: no per-film data, model inputs or profile content. The figures come from a local analysis by the operator session; the inputs, outputs, extraction prompt and scripts are not committed, so they cannot be re-checked from the repository.

## Verdict

- **Prediction:** adding the fields (P1) cannot be told apart from the control (P0). No primary metric has a 95% interval entirely on one side of zero. Under the rule fixed before the run this supports no conclusion about usefulness, and the fields are not rejected.
- **Extraction:** only `ensemble_character_depth` and `emotional_payoff` passed the thresholds on the eight checked films. Neither is marked `supported`, because the contrast-film check that the rule also requires was not run.
- No P0 or P1 run beats the constant 3.5 on MAE.

## Setup

- Model: `gemma` (the executor model), through the JSON mode of the [shadow replay](../../architecture/prediction-pipeline.md#worker-executor-adr-0318-disabled) ([#2628](https://github.com/vladimino/iptv-watchlist/pull/2628), merged as `91013a13`).
- Fields: `world_discovery_strength`, `narrative_recontextualization`, `relationship_evolution`, `ensemble_character_depth`, `antagonist_motivation_consistency`, `action_set_piece_quality`, `emotional_payoff`, `horror_suspense`, `humorStyles`.
- Extraction input: the saved E3a arm E input without the Kinopoisk review texts (they were not stored), plus the saved aspects. This is not the full improved research input.
- P0: the prediction on the saved arm E input. P1: the same input plus the new fields among the facts; system prompt and profile unchanged. All nine fields were added together, so no single field's contribution is measured.
- Extraction, P0 and P1 were each run twice (`x`/`xr`, `p0`/`p0r`, `p1`/`p1r`). Instances `e2-20261230-{x,xr,p0,p0r,p1,p1r}-{1,2}` all completed, with no failures.
- **Not run:** the 16 contrast films (so the expected directions for them were not tested) and the step 0 probe of `humorStyles` with the old prompt (so why the earlier probe returned it empty is still unknown).

## Extraction

All 40 answers of both runs passed format normalisation. "Repeat" is the number of films, of 40, with the same value in both runs. "Confirmed" is the checker's count among the checked films with a value that could be verified. The strength columns are strong / medium / weak / unknown / not applicable, from the first run. The rule for `supported`: at least 90% of checked values confirmed, at least 80% repeat agreement, at least two concrete values on 10% or more of films each, plus the contrast pairs.

| Field | Strength values | Repeat | Confirmed | Against the thresholds |
|---|---|---:|---:|---|
| `world_discovery_strength` | 11 / 26 / 0 / 1 / 2 | 40 | 3 / 8 | not supported |
| `narrative_recontextualization` | 20 / 13 / 0 / 7 / 0 | 38 | 2 / 6 | not supported |
| `relationship_evolution` | 17 / 21 / 2 / 0 / 0 | 39 | 6 / 8 | not supported |
| `ensemble_character_depth` | 1 / 28 / 9 / 2 / 0 | 39 | 8 / 8 | passed, contrast check missing |
| `antagonist_motivation_consistency` | 23 / 11 / 0 / 6 / 0 | 38 | 6 / 7 | not supported (86%) |
| `action_set_piece_quality` | 19 / 16 / 3 / 1 / 1 | 39 | 5 / 7 | not supported |
| `emotional_payoff` | 15 / 19 / 2 / 4 / 0 | 39 | 8 / 8 | passed, contrast check missing |
| `horror_suspense` | 6 / 16 / 6 / 4 / 8 | 40 | 4 / 5 | not supported (80%) |
| `humorStyles` | see below | 39 (set of styles) | 4 / 6 | not supported |

- The eight strength fields all met the two-values rule.
- `humorStyles` is no longer always empty: present on 16 films and absent on 24 (repeat: 15 and 25). Coverage is visibly incomplete.
- Typical errors: strong or medium "a twist changes the meaning" or "world discovery" where the source says nothing of the kind, and action strength inferred from the mere presence of action.
- Verification was done by **one AI checker**, not a person, on eight of the 40 films, before the owner's ratings were loaded, against the films' inputs (Wikipedia, materials, observations). `unknown` counted as unverifiable. With five to eight judgements per field one error decides the outcome, and some judgements are borderline.

## Prediction: P0 against P1

Paired bootstrap over films (20,000 resamples, seed 20261230), 95% intervals. 14 of the 40 films are rated 4.0 or more. p4 is the predicted probability of 4.0 or more. P@10 and R@10 are precision and recall in the top 10. MAE and bias are in rating points. Lower is better for MAE and Brier.

| Metric | P0 | P1 | P1 − P0 [95%] | Repeat: P0r, P1r | Repeat difference [95%] |
|---|---:|---:|---|---|---|
| Pairwise order | 0.625 | 0.637 | +0.011 [−0.029, +0.061] | 0.644, 0.667 | +0.024 [−0.008, +0.078] |
| AUC 4.0+ (p4) | 0.637 | 0.699 | +0.062 [−0.025, +0.157] | 0.662, 0.716 | +0.054 [−0.022, +0.137] |
| AUC 4.0+ (rating) | 0.680 | 0.662 | −0.018 [−0.089, +0.060] | 0.692, 0.707 | +0.015 [−0.035, +0.071] |
| P@10 | 0.484 | 0.650 | +0.166 [−0.017, +0.350] | 0.526, 0.626 | +0.100 [0.000, +0.238] |
| R@10 | 0.346 | 0.464 | +0.118 [−0.014, +0.269] | 0.376, 0.447 | +0.071 [0.000, +0.179] |
| Recall 4.0+ | 0.857 | 0.929 | +0.071 [0.000, +0.235] | 0.929, 0.929 | 0 |
| MAE | 0.525 | 0.562 | +0.037 [−0.013, +0.088] | 0.537, 0.525 | −0.012 |
| Exact | 0.325 | 0.250 | −0.075 [−0.175, 0.000] | 0.275, 0.275 | 0 |
| Error ≤0.5 | 0.725 | 0.725 | 0 | 0.750, 0.750 | 0 |
| Error ≥1.0 | 0.275 | 0.275 | 0 | 0.250, 0.250 | 0 |
| Error ≥1.5 | 0.075 | 0.075 | 0 | 0.075, 0.050 | −0.025 |
| Brier | 0.316 | 0.318 | +0.002 [−0.019, +0.022] | 0.314, 0.304 | −0.009 |
| Bias | +0.275 | +0.338 | +0.062 [+0.013, +0.113] | +0.312, +0.300 | −0.012 |
| False 4.0+ / predicted 4.0+ | 15 / 27 | 18 / 31 | +3 [0, 7] / +4 [1, 8] | 16 / 29, 15 / 28 | −1 / −1 |

- Baselines: MAE is 0.500 for the constant 3.5, 0.650 for the constant 4.0 and 0.595 for the personal mean (3.82); their recall of 4.0+ is 0, 1 and 0; P@10 is 0.35; pairwise order and AUC are 0.5.
- The Brier score of every run (0.30 to 0.32) is worse than that of a constant equal to the share of 4.0+ films (0.23).
- Calibration: in the bin around p4 = 0.75 (19 to 21 films) only 25% to 38% are rated 4.0 or more; at p4 of 0.8 or higher, 60% to 83% are (5 to 8 films).
- The rise in bias and in predicted 4.0+ from P0 to P1 did not reproduce in the repeat.

### Repeat noise

| Pair | Rating changed | p4 changed | Crossed 4.0 |
|---|---:|---:|---:|
| P0 → P0r (same input) | 3 / 40 | 10 / 40 | 2 |
| P1 → P1r (same input) | 5 / 40 | 10 / 40 | 3 |
| P0 → P1 (effect and noise) | 5 / 40 (all up) | 16 / 40 | 4 |
| P0r → P1r | 3 / 40 (1 up, 2 down) | 11 / 40 | 3 |

The rating changes from adding the fields are of the same size as those from a plain repeat; p4 changed somewhat more in the first pair. Chosen after seeing the results: the Brier interval between the identical-input runs P1 and P1r also excluded zero (−0.029 to −0.0003), so a single interval of that kind proves nothing here.

## Spend and runtime state

- Spend was $0.134 by the difference of `prediction_spend` (the month's model row, 1,897,996 to 2,031,662 micro-USD), within the approved $0.35. The difference includes any other background use of that model in the window.
- `PREDICTION_EXECUTOR` was set to `shadow` for the run and removed afterwards; the removal was verified in the Worker secret list.
- Replay writes no predictions.

## Limits

- 40 development films already used for model comparisons; no holdout. Only large effects could be detected.
- No correction for multiple comparisons.
- One repeat of each configuration.
- The model may rely on its own memory of a film.
- Usefulness of single fields, and effects on similar-film suggestions or explanations, were not tested.
