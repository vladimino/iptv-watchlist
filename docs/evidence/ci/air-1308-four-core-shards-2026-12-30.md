# AIR-1308: four core shards and refitted weights

30 Dec 2026 (UTC). [AIR-1308](https://trello.com/c/JvbuWy6i). The owner chose four shards after the [AIR-985 evidence](air-985-shard-runner-capacity-2026-12-30.md). Built on `origin/main` `be9f64b8`. No test is added to or taken out of the core selection by the split, and no threshold changes. **The times below are modelled; no four-shard run exists yet.**

## Change

- `Test shard 4 of 4` is a new core job and is in `needs` of `deploy`. All four jobs run `--shard N/4`. `Test shard 2 of 3` and `Test shard 3 of 3` keep their names because the ruleset on `main` requires them.
- `tests/ci-shards.mjs` fails when a shard is missing, runs twice, is renamed, or is not in `needs` of `deploy`.
- `scripts/refit-core-weights.mjs` makes the refit repeatable ([method](../../process/ci-telemetry.md#refit-the-core-shard-weights)).

## Refit

Source: the 40 newest complete core runs (32 pull request, 8 push), created 30 Dec 13:18 to 18:13 UTC, 120 job logs. Command: `ci-telemetry.mjs --window 40 --logs 40 --max-runs 300 --save-bundle`, then `refit-core-weights.mjs --write`.

- Entries went from 602 to 699: 205 added, 383 changed, 108 removed. 41 of the removed names are not in the core suite any more; the rest now round below 2.
- Largest corrections: `catalog-enrichment-universal.mjs` 10 to 160, `film-prediction-runtime.mjs` none to 122, `person-enrichment-executor.mjs` none to 97.
- The serial-only files keep 32 and 38. Only the two test files of this change have no measured time.

## Plan for the current tree

1200 core files, each in exactly one shard. The model replays the real plan with six parallel slots; "time" is at average runner speed, "mean max" includes measured runner variation.

| Plan | Files per shard | Time per shard | Mean max | p90 |
| --- | --- | --- | --- | --- |
| 3 shards, previous weights | 399 / 400 / 401 | 390 / 470 / 527 s | 563 s | 663 s |
| **4 shards, new weights** | 295 / 302 / 302 / 301 | 305 / 319 / 334 / 321 s | **388 s** | 420 s |

- Out of sample (weights from the older 20 runs, times from the newer 20): 391 s for four shards against 569 s for the previous plan.
- Check of the model: the 40 runs measured a mean max of 551 s, so the model is about 2% high for the previous plan. The runs also contain older trees and pull request files.

## Limits and follow-up

- Until the owner adds `Test shard 4 of 4` to the required checks, a failing fourth shard stops the deploy but not a merge.
- Once it is required, an open pull request whose last run predates this change needs a new run, because that run has no fourth check.
- **Rollback once the check is required:** the owner first removes `Test shard 4 of 4` from the ruleset, then the revert merges. Otherwise every pull request is blocked, the revert included ([runbook](../../runbooks/deployment.md#removing-a-required-test-job)).
- Compare 20 core runs after the merge with this table. A mean max above about 420 s means the model does not hold.
