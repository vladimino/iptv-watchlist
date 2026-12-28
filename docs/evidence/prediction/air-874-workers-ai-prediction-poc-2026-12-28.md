# AIR-874: Workers AI prediction proof of concept (2026-12-27 to 2026-12-28)

Offline experiments from a session. No D1 or R2 writes, no runner submit, no deploy, no activation. Figures are bounded to these samples; no personal rating list is recorded here. The scripts and search texts were temporary session files and are not in the repository, so the runs cannot be replayed exactly.

Links: [AIR-874](https://trello.com/c/9VGQ0IGF), [AIR-1226](https://trello.com/c/q4zjHDRt), [PR 2472](https://github.com/vladimino/iptv-watchlist/pull/2472).

**Verdict:** GO for design: the facts-then-prediction variant is good enough to decide on a Worker-side executor. Quality acceptance is still open and needs a shadow run.

## Method

The model saw Cloudflare Web Search text and the Taste Profile with named-Film anchors removed for tested Films; the Film's own rating was never in the input. MAE is the mean absolute error in stars against the owner's rating; AUC measures separating Films rated 4 or higher.

The final variant: call 1 extracts facts without evaluations; call 2 predicts from the facts, ratings of similar Films and of other parts of the series (from outside the test sets). Model: `@cf/google/gemma-4-26b-a4b-it`.

## Results of the final variant

| Set | Arm | MAE | AUC 4+ | Errors of 1.5 or more |
|---|---|---|---|---|
| 99 Films not used before | final variant | 0.42 | 0.70 | 2 |
| same | earlier variant (examples, one call) | 0.58 | 0.57 | 9 |
| same | stored ChatGPT predictions | 0.64 | 0.65 | 18 |
| same | constant 4.0 | 0.43 | 0.50 | 0 |
| 99 earlier test Films | final variant | 0.47 | 0.77 | 6 |
| same | stored ChatGPT predictions | 0.59 | 0.70 | 10 |

On the 200-Film development set, one call with rating examples scored MAE 0.568, the same with the series rule and a stricter minus rule 0.510, and facts-then-prediction 0.425.

## Full contract

On 30 backlog Films without a prediction, 16 of 30 items passed the repository's `fingerprintIssues`, `predictionIssues` and `assessmentIssues` as generated, and 30 of 30 after a code-side mapping of out-of-enum values and two empty lists. `prepareItem` was not run. The model reported `high` confidence on 28 of 30. Eleven of 30 had at least 8 of 13 execution dimensions unknown or very little search text.

## Cost

Per Film with the full contract about USD 0.0035: search about USD 0.002 (estimate), facts call about USD 0.0002, prediction call about USD 0.0013.

## Other findings

- A longer instruction alone raised ratings without improving separation.
- Rewriting the prompt without rating examples did not help on the development set.
- Hermes Agent obtained pages for only 10 of 30 Films, partly because of harness faults; its model cost per Film was about USD 0.0076 against USD 0.00087 for one call; it shows no measured gain and does not prove that reading pages is useless.

## Limits

The fresh set had no Film rated 2.5 or lower, so recognising dislikes is not measured for the final variant. The constant baseline matches its MAE there, and the AUC advantage over ChatGPT is not statistically established. The stored ChatGPT predictions had no rating examples and are not verified as blind. Tested Films are ones the owner watched and are likely better covered than the backlog.
