# ADR 0317: An owner answer goes ahead of a running Discovery chunk

**Status:** Accepted 2026-12-27  
**Original decision date:** 2026-12-27 (owner choice of the behaviour)  
**Recorded at:** 2026-12-27  
**Approval source:** Product Owner choice «Пропускать вперёд» of 2026-12-27, [recorded by the Delivery Controller on PR 2444](https://github.com/vladimino/iptv-watchlist/pull/2444#issuecomment-8127868270)  
**Related work:** [AIR-1218](https://trello.com/c/oFx1DLfJ), [AIR-1217](https://trello.com/c/Gr3HJIL0)  
**Supersedes:** None  
**Superseded by:** None

## Context

A Discovery chunk holds the resolver lease for up to five minutes, and chunks follow one another while the programme is worked through. Every owner write of the Limb needs that lease, so an answer given meanwhile was refused. The owner chose «Пропускать вперёд» on 27 December 2026: the answer goes through within seconds or tens of seconds.

The identity confirmation answered `writer_active` while a lease was live, and the writes answered `lease_held`. Two writers must still never work at once. The owner decision is compare-and-swap protected; `discovery_admission` rows, which «Это он» writes when it adds a film (ADR 0313), are not.

## Decision

1. **The lease stays the only fence.** An owner answer never writes beside a chunk. The chunk gives the lease up and the answer takes it.
2. **Request.** An owner route refused by a Discovery lease writes one well-known `discovery_intent` row (`owner-lease-request:v1`, state `approved`, valid 60 seconds), reads the lease every 1.5 seconds for at most 25 seconds, and withdraws the row once served. No schema change. Covered: identity confirm when it would answer `writer_active`, identity execute, revoke execute, the removal of an added film, «Не фильм» and its undo, «Это фильм».
3. **Chunk.** A paged chunk reads that row by primary key at most once per 10 seconds, at safe points between units. A fresh request makes it end early as a partial chunk: what is written stays, and nothing unprocessed is marked or charged. The cheap pass, the TMDB candidates, both revalidation passes and the replay and binding laps keep their first unit of work. Receipt recording, receipt settlement, a legacy sweep not yet started and the canonical admission catch-up may be put off whole: their records stay pending and their cursors stay.
4. **No starvation.** A chunk records the request it honoured in the Discovery status, so one request cuts one chunk; an abandoned request cannot cut a second. A yielded chunk never ends the series, so the next chunk takes what was put off; it spends no chunk of the series and touches no failure or recovery budget. The Workflow waits 15 seconds before the next chunk. An answer stops waiting when the publication takes the lease; a failed read or write during the wait ends in the ordinary refusal.
5. **Unchanged refusals.** The ADR 0135 pause and the publication's lease (`holder_kind='epg'`) refuse at once. A record the chunk changed meanwhile is refused `record_changed`; for an added film that is checked again under the lease, before anything is written.

Not decided: the group assignment, reconsideration and policy exclusion keep the immediate refusal.

## Alternatives considered

Refusing with an explanation of when to come back (the earlier choice of AIR-1217 for a running chunk): the owner still has to return and press again. Writing beside the chunk: admission rows have no compare-and-swap.

## Consequences

- An answer during a chunk takes up to about 25 seconds instead of being refused; a unit longer than that still ends in `lease_held`.
- Each honoured request costs one shortened chunk, and the next one repeats the preparatory reads of a chunk (select, catalogue index, lap state). The number of requests is bounded by the owner's own clicks.
- While a request is waiting nothing reserves the lease: another writer may take it first; the answer keeps waiting within its limit.

## Recovery and migration boundary

Reverting the code is enough. The request row is inert to older code. This record authorizes no production operation.

## Evidence

- **Original decision:** [owner choice of 27 December 2026](https://github.com/vladimino/iptv-watchlist/pull/2444#issuecomment-8127868270).
- **Implementation:** the pull request that adds this file.
- **Dated verification:** not recorded.
- **Uncertainty:** the time a production chunk needs to reach a safe point under an overloaded D1 is not measured.

## Follow-ups

None.
