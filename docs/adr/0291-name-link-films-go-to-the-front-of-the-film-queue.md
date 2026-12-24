# ADR 0291: The AIR-1013 name-link Films go to the front of the Film queue, temporarily

**Status:** Proposed
**Original decision date:** 2026-12-24
**Recorded at:** 2026-12-24
**Approval source:** pending. The owner asked in chat on 2026-12-24 to put all the remaining name-link Films at the front of the queue and let credits wait; the Delivery Controller records the decision on the PR.
**Related work:** [AIR-1013](https://trello.com/c/v0KwICCg)
**Supersedes:** None. It temporarily amends points 2 and 4 of [ADR 0282](0282-films-without-core-go-before-all-other-film-work.md).
**Superseded by:** None

## Context

About 500 Films still need the Letterboxd-TMDB Person link, and about 340 more have `due` `letterboxd` credits rows. A re-armed row keeps its old `due_since`, so armed Films waited behind thousands of other rows, and the operator allowed 25 unfinished Films at once. Duplicate Persons spoil the portraits assigned meanwhile.

## Decision

1. A front Film is one whose `source_changed`/`letterboxd`/`credits` signal carries `cause_ref=air_1013_name_link` and whose `letterboxd` credits rows are runnable (`due` or `deferred_repair`, not held, not backed off, not `owner_blocked`, no identity disagreement, not redirected). The list is derived at run time; no migration, flag, queue or stored state.
2. Front Films go before all other Film work that has core, live or background. Films without core and the addressed obligations stay ahead; while Films without core wait, front Films take the one-in-eight turn of the other work.
3. A front pick counts as one turn in the shares, whatever it committed. While front Films wait, the Person lane gets its floor per run and no share of the picks.
4. A Film gets one step per run. A Letterboxd transport outcome or cooldown ends the priority for that run.
5. The operator may arm or mark every Film at once. A Film whose rows are already due gets a consumed marker signal; its rows are not touched.

## Consequences

Other credits, translations and refresh wait until the front list empties, and Person enrichment slows. Letterboxd is asked more often; a challenge would pause all Letterboxd work. The priority ends by itself; the code can be removed afterwards.

## Recovery and migration boundary

`--withdraw` lifts the priority without converting data, and so does a code rollback. This record authorizes no production operation.
