# Free prediction model (research snapshot)

Offline research code behind the owner decision of 2026-12-30: the rating prediction shown on the site comes from a free statistical model, without AI. This is not runtime code, and nothing here is imported by the Worker or run by CI.

## Privacy

The scripts read the owner's ratings and write them to local JSON files (`rated.json`, `sample100.json`, `data.json`, `profile.txt`). Never commit those files or any script output that joins a title or film id with a rating. Only code, hyperparameters (`best.json`) and aggregate metrics belong here.

## The model

Ridge regression over one feature vector per film (`model.py`), fitted on the rating history:

- TMDB rating, the same rating shrunk towards a prior by vote count (and its square), log votes;
- year, runtime, before 1985, black-and-white, musical, non-English, animation;
- shrunk mean rating residual of the film's genres, directors, actors (billing ordinal < 6), first production country, original language, decade and TMDB keywords;
- franchise (TMDB collection): residual of the other parts, weighted by `exp(-year distance / tau)` and shrunk.

Chosen hyperparameters: `best.json`. Two profile stops are applied after the fit (`stops.py`): black-and-white or silent is capped at 2.75; a deliberate skip from the taste profile is capped at 2.5. `final.py` also measures wider hand rules (before 1985, musical, slapstick). They lowered accuracy and were **not** adopted.

The continuous score orders lists; the display is rounded to half stars. The explanation is a short list of factors.

## Run order

`pull.py` (ratings) -> build the holdout sample and the profile export (not preserved: they are personal data) -> `fetch.py` (credits and TMDB facts) -> `tune.py` -> `final.py` / `stops.py`. All D1 access is SELECT only (`d1.py`). `names.py` depends on inputs from an earlier local build and is kept for its person-name merge key.

## Aggregate results (2026-12-30)

2,205 rated films; 2,105 in training; 100-film stratified holdout. "No series" removes every other part of the holdout films' franchises from training, which is the honest figure for a film whose series the owner has not rated.

| Holdout (n=100) | pairs in the right order | Spearman | MAE | 4+ share in top 20 |
| --- | --- | --- | --- | --- |
| fitted + stops | 0.788 | 0.673 | 0.561 | 0.95 |
| fitted + stops, no series | 0.760 | 0.626 | 0.613 | 0.85 |
| fitted + stops, half stars | 0.741 | 0.621 | 0.540 | 0.85 |
| free model, no series, no stops | 0.765 | 0.637 | 0.604 | 0.85 |
| TMDB features only | 0.730 | 0.570 | 0.629 | 0.85 |
| Gemma 4 26B (LLM), no series | 0.692 | 0.479 | 0.651 | 0.81 |
| DeepSeek V4.1 Flash (LLM), no series | 0.670 | 0.431 | 0.652 | 0.85 |
| constant | 0.500 | 0 | 0.740 | 0.50 |

Blending either LLM with the free model did not improve on the free model. Ten-fold cross-validation on the training set: pairs 0.722, MAE 0.396; the stops touch 7 training films and do not change it.

The holdout is stratified by rating (half of it is 4+), so these numbers compare models; they are not the accuracy on the whole catalogue.

Merging person ids that belong to one human changes the pair accuracy by about 0.001.
