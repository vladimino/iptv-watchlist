# ADR 0007: Preserve discovery observations separately from transient showings

**Status:** Accepted  
**Original decision date:** unknown (retrospective)  
**Recorded at:** 2026-10-24 (retrospective, [AIR-117](https://trello.com/c/ORglHnul))  
**Approval source:** [AIR-48](https://trello.com/c/rVf8rRoJ)  
**Supersedes:** None documented  
**Superseded by:** None documented

## Context

Broadcast showings expire, while title-resolution uncertainty, evidence fingerprints and retry states may remain useful between EPG generations.

## Decision

Keep a persistent discovery observation/resolution ledger keyed by normalized title and year; `epg/discovery-latest.json` is candidate evidence, `epg/discovery-resolution.json` stores decisions and their retry/evidence state. The currently published shows are a replaceable generation projection, not permanent Film identity. An unresolved observation is not a canonical Film.

## Alternatives considered

Not documented as a verified comparison. Implementation does not establish which other approaches were explicitly considered.

## Consequences

Retry history is preserved without treating old availability as current. Changed title/year/duration/show evidence can legitimately prompt reevaluation; stale or terminal decisions do not silently become current.

## Recovery and migration boundary

Do not clear retry states or replay production discovery when restructuring evidence. Any authoritative storage migration is a separate approval.

## Evidence

- [AIR-48](https://trello.com/c/rVf8rRoJ)
- [Film/Person contract](../reference/domain/film-person.md)
- [Candidate discovery](../reference/domain/candidate-discovery.md)

**Uncertainty:** The original approval timestamp is not inferred from a later implementation or observation. Historical measurements are scoped to their recorded generation and cannot grant new operational approval.

## Follow-ups

[AIR-117](https://trello.com/c/ORglHnul); any subsequent change to this architectural invariant needs a new decision and independently approved rollout.

## Amendment 2026-12-27: airing times are not retry evidence

**Status:** Accepted  
**Decision date:** 2026-12-27 (owner; option «Время не в счёт + 30 дней»)  
**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2443#issuecomment-8125409218)  
**Card:** [AIR-1219](https://trello.com/c/zb66bKHy)

**Context.** The evidence key carries every airing, so any schedule shift reopened an observation, including one that had given up. [Measured](../evidence/discovery/air-1219-airtime-retries-2026-12-27.md): 1019 of about 1203 actionable observations differed only in airing times.

**Decision.** This replaces, for retry and stop rules only, the sentence of this ADR that changed show evidence prompts reevaluation.

- A shift or addition of airings does not reopen an observation. A changed title, year or set of durations does, and starts a new attempt series.
- The 1, 2, 4 and 7 day backoff stays, counted in daily passes. Airing shifts used to bring a row back early; without them an exact N-day due time would often be met only by pass N+1, so the due time is N days less 12 hours. The 30-day re-check uses the same grace. Retry times stored before the change keep their exact value, so their next wait can be one pass longer, once.
- An observation that gave up after five attempts is checked again once per 30 days. A failed re-check keeps it given up for another 30 days.
- The exact evidence key and the write fences on it do not change. Stored decisions are compared without the airing segment, so no migration or rewrite is needed.

**Alternatives.** Keep airing times as evidence (most of the work repeats unchanged questions); never re-check a given-up observation (a film added to TMDB later would not be found).

**Accepted loss.** A film added to TMDB later is found with up to 30 days of delay.
