# AIR-1114: pilot of the AI check of Russian Person names (24 Dec 2026)

Observed 24 Dec 2026. Read-only D1 reads and Workers AI calls on about 200 programme People (of 3,306), allowed by the owner ([ADR 0296](../../adr/0296-owner-film-and-people-admin-with-platform-checked-person-names.md), [PR 2199](https://github.com/vladimino/iptv-watchlist/pull/2199)). Nothing was written to the database or the site. No name is kept in the repository.

This file records the aggregates reported on the [AIR-1114 card](https://trello.com/c/gBddxP0s) and in ADR 0296. It was written on 25 Dec 2026 from those records; the pilot script and its raw answers are not in the repository, and no run was repeated.

**Method.** A model receives the original (non-Cyrillic) name, never the current Russian one, and writes the Russian spelling; a name that equals the current one is confirmed, otherwise it is a doubt. Errors were judged by the agent that ran the pilot, without reference sources.

## Run 1: the rule first accepted (gemma-4-26b first, qwen3.8-27b for disagreements)

| Measure | Result |
| --- | --- |
| Confirmed | 141 of 200 (70.5%) |
| Doubts | 59 of 200 (29.5%); about 975 over all programme People (about 770 to 1,180) |
| Cost | 2,083 neurons, about $0.023 (both models on every name); a full pass about $0.16 (estimate) |

Verdict: **not to be enabled in this form.**

- All 59 names of the AI tier had been written by the gemma fallback, and the same gemma confirmed them (4 doubts only): self-confirmation, not a check.
- An `aka` variant (for example a full birth name) was often the input instead of the main name: 17 of 200, 11 of which became doubts.
- 3 of 200 People had no Latin name; the model saw the Russian one and echoed it.
- About 1.5 to 4% of the confirmed names looked wrong or questionable; about one doubt in ten was a really wrong current name.

## Run 2: the same 200 People, the revised rule (ADR 0296 decision 2)

Input not Cyrillic, `aka` only when nothing else gives an input; first `deepseek-v4.1-flash`, then gemma; a model does not confirm a name it wrote (qwen instead); «мл.» equals «младший».

| Measure | Result |
| --- | --- |
| Doubts | 58 of 200 (29%); about 950 over all programme People (about 750 to 1,150) |
| 11 current names judged wrong or missing and 7 questionable | all 18 among the doubts, none confirmed |
| Cost of a full pass over all programme People | about $0.15 |
| Film titles added to the prompt | no benefit (within a few names of 200 for every model) |

For the important People only (directors and the first three billed actors, the scope the owner chose): 20 doubts among the 76 of the sample, about 330 over 1,263 (about 200 to 450); a full pass about $0.06.

## Conclusion and limits

The revised rule is usable: it left no name judged wrong among the confirmed ones of this sample. The figures are optimistic: the rule was chosen among variants on the same sample, the judgement had no reference sources, and a wrong name that the source and a model spell the same way is confirmed. A replacement of a model is measured on this kind of sample before use.

The normalization and comparison rule is tested in `tests/person-name-check.mjs`.
