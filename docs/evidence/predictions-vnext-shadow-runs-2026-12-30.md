# Predictions vNext: executor shadow runs and Taste Profile v4

[AIR-1284](https://trello.com/c/HBncXrse) and [AIR-1283](https://trello.com/c/EsFSIJ11) · 30 December 2026.

Historical record. It applies only to the code, profile and film sample of these runs.

## What ran

Manual `shadow` instances of `iptv-prediction-executor` on the same 40 rated films. A shadow run stores no prediction and no fingerprint; it records model and search spend. The executor variable was set to `shadow` for the runs and deleted afterwards (verified absent). Models: Gemma 4 26B (executor base), DeepSeek V4.1 Flash, GLM 5.3.

Metrics compare a predicted rating with the owner's rating. MAE is the mean absolute error; AUC and Brier refer to "rating 4.0 or higher". The share of films rated 4.0 or higher in the sample is 0.35, and always predicting 3.5 gives MAE 0.50.

## Baseline, Taste Profile v3

| Model | MAE |
| --- | --- |
| Gemma | 0.588 |
| DeepSeek | 0.487 |
| GLM | 0.537 |

On this sample only DeepSeek under v3 does better than the constant 3.5.

## Paired run, v3 against the v4 draft

The draft was passed as `draftProfile` (PR 2527): both arms of one instance read the same facts. 40 of 40 films, no failures. Instances `cf_af4c683a6ec3b7d2b64208b9926154910813aad6f6e7beba30376f8e7a43d014` and `cf_63d8cd32cbf5d0590e0e452c1f67e79c7f11a9c4797890c9096ae748ea9e541f`. Spend about $0.38.

| Model and profile | MAE | Correlation | AUC | Brier |
| --- | --- | --- | --- | --- |
| Gemma v3 | 0.588 | 0.119 | 0.644 | 0.284 |
| Gemma v4 | 0.550 | 0.056 | 0.665 | 0.296 |
| DeepSeek v3 | 0.450 | 0.274 | 0.71 | 0.207 |
| DeepSeek v4 | 0.513 | 0.115 | 0.676 | 0.219 |

MAE difference v4 minus v3, 95% interval: Gemma −0.037 [−0.112, 0.038]; DeepSeek +0.063 [−0.012, 0.15].

**Result: no accuracy gain from v4 is shown.** Both intervals include zero, and correlation fell for both models. DeepSeek under v3 scored 0.487 in the baseline and 0.450 here, so differences of a few hundredths between separate runs are not evidence.

## Field probe (`probeFields`, PR 2531)

Films with a value other than unknown or not applicable, out of 40:

| Field | Films |
| --- | --- |
| relationship_evolution | 37 |
| ensemble_character_depth | 37 |
| narrative_recontextualization | 35 |
| emotional_payoff | 34 |
| world_discovery_strength | 32 |
| action_set_piece_quality | 28 |
| horror_suspense | 25 |
| antagonist_motivation_consistency | 15 |

Values were mostly `medium`, with no visible link to the ratings in this sample. Sources were mostly the Wikipedia text, so the values are a model's reading of a plot summary. Mechanics: `causal_mosaic` 15, `world_discovery` 12, `hidden_design` 1. `humorStyles` was empty for all 40 films; a format defect is the likely reason, but the raw answer is not stored and the cause is not established. The probe predicts from freshly extracted facts.

## Owner decisions, 30 December 2026

- Publish the v4 draft as a cleanup of the profile, with no claim of better accuracy.
- Fingerprint schema: add only the three mechanics. This chooses a direction; the ADR is a separate decision.

## Publication

Taste Profile version 4 was published at 04:43 UTC with change scope `global`. Read-back hash `e72a485bd2a849ea9211d079aaacdc81503dc940b864b5512f1e0fdcfe07a677` equals the hash of the draft file. The executor stayed off and no recalculation was started. Rollback: publish the version 3 content as a new version.
