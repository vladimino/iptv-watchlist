# ADR 0281: A Diary Film without core is addressed like a Watchlist Film

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/1986#issuecomment-7991600707)
**Related work:** [AIR-815](https://trello.com/c/tUbTyFQe), [AIR-697](https://trello.com/c/hgcBWBXg); [ADR 0275](0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md)
**Supersedes:** None. It extends the addressed selection of [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) decision 6 to a second source; its other rules and [ADR 0280](0280-films-without-core-are-served-first.md) stand.
**Superseded by:** None

## Context

The Diary run admits Films it does not know. The universal `present` signal queues them, but only unsettled Watchlist occurrences jump the queue, so a Diary Film waited behind the oldest-first backlog (about two days at the time). The owner decided that Films admitted or touched by the Diary get the same enrichment priority logic as Watchlist additions.

## Decision

1. A Diary obligation is derived at pick time from a `personal_viewing` row and the enrichment state: a pending anchor check or a `due` `core` row, and core not yet usable by the same readiness rule as for Watchlist. Nothing is stored; no migration, flag, queue or orchestrator.
2. It is worked like a Watchlist first core: addressed pick ahead of the backlog, identity and core (with the titles of that step), next-tick retry after a transport failure or a thrown step, the immediate TMDB fill while Letterboxd is unavailable, and the Person lane waits.
3. It is bounded, because it has no occurrence that ends it:
   - **Only recent viewings.** The viewing was first observed within the last 24 hours. History, imports, recovery and reassignment keep their original observation time, so they never queue.
   - **Newest first, few at a time.** At most 10 Films are addressed, newest observation first.
   - **Bounded read.** Only the 100 most recently stored viewing rows are read, so the cost does not grow with the history.
   - **A few fast attempts.** After 3 failed attempts in a row (transport or thrown step) the Film is ordinary work again, with the ordinary backoff ladder and no Person hold. A core that waits for repair is not addressed either.
   - **Person waits briefly.** Only while the next attempt is at most ten minutes away.
4. The [ADR 0280](0280-films-without-core-are-served-first.md) share stays: when other live work is owed its turn, a Diary obligation yields it.
5. Every Watchlist obligation stands before every Diary one, and the Diary never takes a Watchlist place. Watchlist rules are unchanged.
6. Already admitted Diary Films outside these bounds stay with the ordinary order, which already serves Films without core first (ADR 0280).
7. Not decided: a Diary settlement record or breach measurement. The ten-minute clock of ADR 0232 is measured for Watchlist only.

## Alternatives considered

- Writing a Watchlist-style occurrence and acknowledgement for Diary Films: needs new rows and a schema change for facts that `personal_viewing` already holds.
- Only marking Diary Films `live` in the priority class: they would still wait behind older core-less Films.

## Consequences

A Diary run adds few Films (a feed of 10), so the Watchlist waits at most for a Film step already in progress. A Film not finished within a day, or failing repeatedly, loses precedence and waits in the ordinary order. More than 100 viewing rows stored after a fresh one (a large import right after a run) push it out of the read, with the same effect. The read depends on rowid order, which holds because `personal_viewing` is an ordinary rowid table.

## Recovery and migration boundary

A code rollback restores the previous order; no data is converted. No production operation is authorized by this record.

## Evidence

- **Original decision:** the Product Owner's chat decision of 2026-12-23, to be recorded as the PR comment above.
- **Implementation:** `src/catalog-enrichment-drain.js`; `tests/catalog-enrichment-d7-sla.mjs` sections L and M.
- **Dated verification:** read-only D1 reads on 2026-12-23: 90 Diary Films; `film:tmdb:717930`, admitted by the 09:31 UTC run, still waited on its anchor check. Latency after deploy is not yet observed.
- **Uncertainty:** no production latency measurement.

## Follow-ups

None.
