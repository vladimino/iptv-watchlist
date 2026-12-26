# Predictions P10: observed material-input baseline

Operator: [`scripts/prediction-baseline-production.mjs`](../../scripts/prediction-baseline-production.mjs). Contract: [observed baseline](../reference/data/film-prediction-baseline.md), [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 7 and 16. It writes only `observed_baseline` rows of `film_prediction_basis`. The default invocation is inert. **This page authorizes no production write.**

Basis rows are immutable: a schema trigger refuses `UPDATE` and `DELETE`. There is no rollback of a written baseline, so review the dry run before the GO.

## Prerequisites

1. P9 parity accepted and its follow-ups applied (original-title correction, second shadow import), and no shadow import, `--commit` or supplement running. A Film whose shadow pointer arrives later is picked up only by a later dry run.
2. Film metadata re-reading that is meant to precede the baseline is finished. A change made before the baseline that leaves no history row (original title, credits, filling an empty field) becomes part of the baseline and cannot be detected afterwards.
3. `D1_BACKFILL_ACCOUNT_ID`, `D1_BACKFILL_API_TOKEN`, `D1_BACKFILL_DATABASE_ID` in the environment; behind a proxy, `NODE_USE_ENV_PROXY=1`.

## Dry run (SELECT only)

```
node scripts/prediction-baseline-production.mjs --dry-run --target iptv --plan /path/plan.json
```

A writing statement is refused locally. stdout is the summary; progress goes to stderr. Review:

| Field | Meaning |
| --- | --- |
| `counts.owners`, `counts.planned` | Current versions and fingerprint generations of `present` pointers; rows the apply will attempt |
| `counts.provenStaleFilms`, `provenStaleByField` | Films that selection will refresh because the history proves a change after generation |
| `counts.synopsisLanguageOnlyFilms` | Films whose synopsis changed language only; recorded with the current value, not refreshed for it |
| `counts.ownersWithoutGeneratedAt` | Owners with no generation time: no history can be dated against them, so nothing is proven stale |
| `unknownFactsByField` | Facts written with state `unknown` (never compared as same or changed) |
| `counts.unproven`, `unprovenReasons` | Owners left without a basis (not committable input); they stay `basis_unknown` |
| `counts.alreadyBaseline`, `counts.alreadyGenerated` | Present owners skipped because a basis row of that role exists; their model inputs are not read, so no other count covers them |
| `digest` | The binding of the plan file; the owner GO names it |

A dry run reads model inputs only for Films with a present owner that has no basis; the others cost two set-based reads per page of 50 Films. Pending Films are read in batches of 50 at about 45 D1 requests per batch plus about 14 per pending Film (more with larger casts; the per-Film figure is an estimate from the first whole-corpus run, about 15 requests per Film over 5944 Films). Requests are paced under the REST API limit, which is shared with any other operator using the same token. A first run over the whole corpus therefore takes hours: run it in slices, `--film-limit N --after <lastFilmId of the previous slice>`. Each slice is its own plan with its own digest; the plan file is written only when the slice finishes. A coverage re-run over a corpus that already has its baseline is one unsliced run of minutes (roughly 240 requests for the pages, plus the pending Films at the rate above).

## Limits of the proof

- A fact filled from blank to a value writes no history row. A fact that first appeared after generation is baselined as present at generation and is never detected.
- Original title and credits have no change history.
- History rows of reason `merge_discarded` are ignored, including the one that records the survivor's previous value when a merge replaces it: a value that changed only through a Film merge is not proven.
- A baseline row of another `basis_version` compares as `unknown`; the language-only excuse applies to version 1 only and the rule itself does not change the stored form.
- Computed diagnostics read the Films whose synopsis digest differs as rows and run the residual, so their cost grows with that population.

## Apply (owner GO naming the digest)

```
node scripts/prediction-baseline-production.mjs --apply --target iptv --confirm baseline-write --plan /path/plan.json --plan-digest <digest>
```

`--max-writes N` bounds one run. Each row is one compare-and-set `INSERT`: nothing is written when the pointer no longer names that owner, the Film revision or the Person authority moved, or the owner already has a basis. The apply reads no model input, so it is short. A write of unknown outcome stops the run and is not retried (a rate-limit 429 was not executed and is waited out); run the same command again, written rows are not written twice.

## Readback and completion

`written + notWritten` equals the plan size. `notWrittenByReason` splits `notWritten`: `already_has_basis` (a replay or an earlier write), `pointer_moved`, `film_revision_moved`, `person_authority_moved`, `unexplained` (no guard fails at readback: stop and investigate) and `reason_unread` (the readback failed; the writes stand). It is read after each batch, so it reports the state at readback; where several guards fail, the first in that order is counted. Then take a new dry run: `counts.planned` should cover only Films that moved in between (apply that plan under its own GO), and `alreadyBaseline` should match the rows written. At the P11 fence the same two commands re-establish coverage (ADR 0245 decision 16); the apply works under the fence ([closure runbook](prediction-cutover-closure.md#baseline-dry-run-under-the-fence-shows-planned-above-0)).
