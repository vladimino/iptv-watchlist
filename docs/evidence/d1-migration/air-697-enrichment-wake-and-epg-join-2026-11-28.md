# AIR-697: enrichment eligibility, causal wake and the EPG join of a fresh Watchlist admission

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline evidence on the bundled Worker (no network, no Cloudflare, no production read or write). Third slice, after [the open-authority harness](air-697-open-authority-harness-2026-11-28.md). The 10-minute SLA is **not** proven by this slice.

## Proven offline (`tests/letterboxd-sync-bundle-open-authority.mjs`, section E)

Production-like fixture, not live state: the control and the `rated` scope are activated the way production holds them (no other scope), a recording Workflow is bound, and one new id is listed.

- **Precondition.** Before the addition the real selector `runnableSignals` returns nothing, no instance was requested and no run record exists.
- **Admission.** One verified `film_rated_admission` row names the new Film, and one applied shared receipt exists under the common operation key `admission:lid:<lid>` (origin `rated_admission_retention`).
- **Eligibility.** `runnableSignals` returns exactly one signal: `admitted`, subject `tmdb:<id>`, source `rated`, cause `film_rated_admission`, the new Film. A Watchlist admission is covered by the active scope.
- **Wake request.** The post-commit wake requested exactly one drainer instance in the same slot, and the run record (`catalog_enrichment_run`) is `running` and names that very instance.
- **Replay.** A later slot with the same list writes no receipt and requests no second instance.

The claim is bounded to eligibility and the wake request. The enrichment itself, its output and any serving read model are not run here.

## The showings join: what is and is not established

Corrected after review. The EPG publication is daily, not hourly (the hourly tick is not a publication), and [ADR 0142](../../adr/0142-epg-owned-generation-addressed-discovery-slots.md) lets Discovery assign addressed slots and repair missing assignments in the SAME published run without a generation bump; the completed read already includes those assignments. So "a new Film waits for the next generation" and "the EPG Canonical Producer is a dependency" are **not** established.

What the code shows: [`WatchlistComposition.composeWatchlist`](../../../src/domain/watchlist-composition.js) joins a new member's showings at read time only with a trusted identity AND a confirmed stored show row for that TMDB id in the pinned run (programme films or Discovery-assigned `catalogFilms`); otherwise the card has `shows: []` and `scheduleKnown:false`. That is an availability that is unknown, not confirmed empty, until a valid assignment exists or the next actual publication. Four cases are not yet distinguished by any evidence: no airing at all, an unassigned broadcast, an already verified but unassigned slot, and a stale or unreadable programme. ADR 0186 currently allows waiting for the next scan, whereas AIR-697 requires timely readiness.

Not done and not proposed: no change, and no architecture request. Still to inspect before any concept brief: the current completed programme route, the existing Discovery verified-slot assignment, replay and observation evidence, and whether the new Film satisfies the Film-record eligibility for assignment. A targeted lookup or match for unresolved observations is only a hypothesis. Any later design must keep: no write on GET, no guessed slot, no second writer, no full EPG rerun, and the approved AIR-699 boundary.

## Limits

- Offline: no real enrichment run (metadata, poster, credits, localization), no serving read model, no latency and no SLA-breach visibility.
- The recorded Workflow binding proves the instance is requested, not that it finishes within a time bound.
