# AIR-697: enrichment eligibility, causal wake and the EPG join of a fresh Watchlist admission

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline evidence on the bundled Worker (no network, no Cloudflare, no production read or write). Third slice, after [the open-authority harness](air-697-open-authority-harness-2026-11-28.md). The 10-minute SLA is **not** proven by this slice.

## Proven offline (`tests/letterboxd-sync-bundle-open-authority.mjs`, section E)

The harness activates the control and the `rated` scope the way production holds them (no other scope), binds a recording Workflow, and runs a whole slot that lists one new id.

- The admission commit writes the same `film_rated_admission` receipt as a rated admission, so the new Watchlist Film is covered by the active scope: an `admitted` signal (source `rated`, cause `film_rated_admission`) is armed and is **runnable** (`runnableSignals` returns it, `hasRunnable` is true). A Watchlist admission is therefore not stranded for lack of a scope.
- The post-commit causal wake (`wakeEnrichment` -> `hasRunnable` -> `kick`) creates the Catalog Enrichment drainer instance **in the same slot**; the 15-minute reconcile cron is only the safety net, not the path.
- Only the Workflow binding is a recorder. The signal, its guard, the receipt and the wake are the real code.

## Where the 10-minute SLA still depends on something else (code reading, not a new test)

- The Watchlist composition ([`src/domain/watchlist-composition.js`](../../../src/domain/watchlist-composition.js), contract tests in `tests/watchlist-composition.mjs`) joins shows of a new member at read time **only** when its identity is trusted AND a stored confirmed show row for that TMDB id already exists in the pinned programme generation (programme films or Discovery-assigned `catalogFilms`). Otherwise the card is returned with `shows: []` and `scheduleKnown:false` until the next EPG scan.
- A Watchlist snapshot commit never rebuilds Discovery and Discovery never reads Watchlist state ([discovery-and-resolution](../../architecture/discovery-and-resolution.md)). The only writer of the programme generation is the hourly EPG publication. So a **new** Film whose airing is not already a stored show row gets its showings only after the next EPG generation: up to about one hour, which exceeds 10 minutes. An existing Film that already has stored shows (Outbreak/Hope type) is joined immediately. This is the concrete dependency on the hourly EPG Canonical Producer; no code in this slice changes it.

## Open (owner decision needed before code)

Removing that dependency for a really new Film needs a materially new behaviour: a bounded, targeted match of already-ingested programme slots of the pinned generation against the newly admitted Film (a Watchlist-scoped read-time or post-admission assignment), instead of waiting for the next EPG generation. It touches the EPG/Discovery write boundary (ADR 0142 decision 3: the EPG is the only writer of the generation), so the options go to the owner as a concept choice, not as a silent default.

## Limits

- Offline: no real enrichment run (metadata, poster, credits, localization) and no serving read model were exercised; only eligibility and the wake.
- The recorded Workflow binding proves the instance is requested, not that it finishes within a time bound.
