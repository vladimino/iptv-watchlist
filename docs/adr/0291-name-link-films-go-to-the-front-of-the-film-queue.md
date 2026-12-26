# ADR 0291: The AIR-1013 name-link Films go to the front of the Film queue, temporarily

**Status:** Accepted
**Original decision date:** 2026-12-24
**Recorded at:** 2026-12-24
**Approval source:** [Product Owner decision, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2109#issuecomment-8028643965), 2026-12-24.
**Related work:** [AIR-1013](https://trello.com/c/v0KwICCg)
**Supersedes:** None. It temporarily amends points 2 and 4 of [ADR 0282](0282-films-without-core-go-before-all-other-film-work.md).
**Superseded by:** None
**Amended by ADR 0308:** Amended in part by [ADR 0308](0308-a-name-link-film-stays-at-the-front-while-any-needed-credits-row-runs.md) (Accepted 2026-12-26; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2337#issuecomment-8088680452)): point 1 counts any runnable credits row the name link needs, not only `letterboxd` rows.

## Context

About 500 Films still need the Letterboxd-TMDB Person link, and about 340 more have `due` `letterboxd` credits rows. A re-armed row keeps its old `due_since`, so armed Films waited behind thousands of other rows, and the operator allowed 25 unfinished Films at once. Duplicate Persons spoil the portraits assigned meanwhile.

## Decision

1. A front Film is one whose `source_changed`/`letterboxd`/`credits` signal carries `cause_ref=air_1013_name_link` and whose `letterboxd` credits rows are runnable (`due` or `deferred_repair`, not held, not backed off, not `owner_blocked`, no identity disagreement, not redirected). The list is derived at run time; no migration, flag, queue or stored state.
2. Front Films go before all other Film work that has core, live or background. Films without core and the addressed obligations stay ahead; while Films without core wait, front Films take the one-in-eight turn of the other work.
3. A front pick counts as one turn in the shares, whatever it committed. While front Films wait, the Person lane gets its floor per run and no share of the picks.
4. A Film gets one step per run. A Letterboxd transport outcome or cooldown ends the priority for that run.
5. The operator may arm or mark every Film at once. A Film whose rows are already due gets a consumed marker signal; its rows are not touched.

## Consequences

Other credits, translations and refresh wait until the front list empties, and Person enrichment slows. Letterboxd is asked more often; a challenge would pause all Letterboxd work. The priority of a Film ends when its rows settle, but the marker (`cause_ref`) persists: if its `letterboxd` credits rows become runnable again, it returns to the front. After the run, `--withdraw` removes the priority for good; the code can then be removed.

## Recovery and migration boundary

`--withdraw` lifts the priority without converting data, and so does a code rollback. This record authorizes no production operation.
