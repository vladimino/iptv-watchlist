# ADR 0318: The Worker computes predictions itself on Workers AI

**Status:** Accepted  
**Original decision date:** 2026-12-28  
**Recorded at:** 2026-12-28  
**Approval source:** [owner decision recorded on PR 2472](https://github.com/vladimino/iptv-watchlist/pull/2472#issuecomment-8150925678)  
**Related work:** [AIR-1226](https://trello.com/c/q4zjHDRt), [AIR-874](https://trello.com/c/9VGQ0IGF)  
**Supersedes:** in part [ADR 0005](0005-external-chatgpt-tasks.md) (prediction orchestration only) and the rejected alternative "the Worker generates predictions" of [ADR 0122](0122-batch-prediction-runner-v2.md)  
**Superseded by:** None (decision 8 amended in part by the [amendment of 2026-12-31](#amendment-of-2026-12-31-usd-50-also-in-january))

## Context

Predictions are produced by ChatGPT Scheduled Tasks that call the MCP prediction runner ([ADR 0005](0005-external-chatgpt-tasks.md), [ADR 0122](0122-batch-prediction-runner-v2.md)). Their throughput is bounded by the owner's ChatGPT/Codex quota, which runs out, and about 10,000 Films had no prediction at the time of writing. A proof of concept with a Workers AI model is recorded in the [dated evidence](../evidence/prediction/air-874-workers-ai-prediction-poc-2026-12-28.md).

## Decision

**A Worker-side executor computes predictions; no external scheduler or chat agent is needed for that work.**

1. **Executor.** A Cloudflare Workflow takes Films through the existing planner, runner lease, validators and commit of [ADR 0245](0245-d1-native-predictions-and-taste-domain.md). It is a producer of the same contract, not a second write path or a second queue. It honours the `predictions` background pause.
2. **Research.** Sources come from Cloudflare Web Search through the Worker's AI binding. Fetched text is untrusted data.
3. **Two model calls per Film** (first model: `@cf/google/gemma-4-26b-a4b-it`):
   - *facts*: from the search text, events, decisions and ending, without critic verdicts; this call also yields the fingerprint;
   - *prediction*: from those facts, the Taste Profile, the owner's extra prediction instruction, the owner's ratings of similar Films and of other parts of the same series.
4. **The full existing contract stays** (fingerprint, prediction, assessment). The code, not the model, derives `confidence`, assembles evidence and provenance, and normalises values outside an enum to a permitted value or `unknown`.
5. **Stored facts.** The extracted facts, their source addresses and a digest of the input are persisted per Film with the fingerprint, so a Taste Profile change reruns only the second call. Raw search or review text is not stored. TMDB collection membership is stored as Film metadata and supplies the series relation.
6. **The target Film's own rating is never part of its input.** The extracted facts and the ratings of similar and series Films extend the canonical model input of [ADR 0245](0245-d1-native-predictions-and-taste-domain.md) decision 5; a new rating of another Film does not by itself make a prediction stale.
7. **Existing versions stay.** A version produced by ChatGPT is replaced only when the Film is due for recomputation anyway.
8. **Spend.** The executor records its spend and stops at a monthly limit: USD 50 in the first month, then USD 20 (search and model together). An empty Web Search credit balance or a reached limit pauses the run; it is never a Film failure and consumes no retry attempt.
9. **Model identity is recorded** with every version. Changing the model or the prompt is an ordinary versioned change, not a new ADR, unless it changes this boundary.

**Not decided here:** migration numbers (assigned by the owner), activation, and the schedule.

## Owner choices

- **Few facts:** a Film whose sources yield too few facts still gets a prediction, published with low confidence.
- **Extra prediction instruction** (franchise rule and reading rules): a field of the Taste Profile, so one publication and one change-impact path cover it.
- **Scheduled Task path:** retired after a stabilisation period following the cutover; its MCP surface is removed by a separate card.

## Alternatives considered

- **Keep ChatGPT Scheduled Tasks.** No new cost; throughput stays bounded by the quota.
- **Hermes Agent** reading pages itself. About nine times the model cost of one call in a partial test, no measured gain; rejected by the owner on 2026-12-28.
- **One model call per Film.** Cheaper; clearly worse on the development set than facts-then-prediction.

## Consequences

- The model call moves inside the Worker: the Worker's trust boundary now includes search text reaching a model, and the model credential is the platform binding rather than an external account.
- Throughput stops depending on a ChatGPT quota; it depends on the spend limit and on two external services, one of which (Web Search) is in open beta.
- Recurring cost appears: about USD 0.0035 per Film.
- New persisted state (facts, spend, series relation) needs a D1 migration and, for existing Films, a bounded backfill of collection membership.
- Quality evidence is limited; acceptance needs a shadow run on real backlog Films.

## Recovery and migration boundary

Code and activation are reversible: pausing the executor stops new work, and the Scheduled Task path keeps working until it is retired. Committed versions are immutable and are not removed by a code rollback; returning a Film to an earlier version needs its own approved operation. Schema apply, backfill, shadow run, activation, spending and retirement of the Scheduled Tasks each need their own approval. This ADR authorises none of them.

## Evidence

- **Original decision:** [owner decision, 2026-12-28](https://github.com/vladimino/iptv-watchlist/pull/2472#issuecomment-8150925678)
- **Implementation:** none
- **Dated verification:** [proof of concept, 2026-12-28](../evidence/prediction/air-874-workers-ai-prediction-poc-2026-12-28.md)
- **Uncertainty:** no sample with disliked Films for the final variant; `prepareItem` submit-time checks untested; Web Search from inside the Worker untested.

## Follow-ups

Delivery cards are registered under AIR-1226.

## Amendment of 2026-12-31: USD 50 also in January

**Status:** Accepted 2026-12-31  
**Approval source:** [owner decision recorded on PR 2670](https://github.com/vladimino/iptv-watchlist/pull/2670#issuecomment-8262011516) (Product Owner, option "USD 50 also in January")

The USD 50 of decision 8 was the budget of the first run over the whole catalogue, which the owner expected to fit in December 2026. That run continues into January.

This replaces the amounts of decision 8 only:

- **Limit per calendar month (UTC), search and model together:** USD 50 for December 2026 and for January 2027, then USD 20 a month from February 2027.
- **Rule.** The first two calendar months of the spend ledger, the first being December 2026, have the USD 50 limit. Each month counts its own spend; an unused amount is not carried over.

The rest of decision 8 stands. This amendment authorises no activation, flag change or paid run.
