# ADR 0286: A recent Watchlist add stays addressed for its titles and credits

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** [PR 2042 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2042#issuecomment-8003295867)
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg)
**Supersedes:** None. It amends decision 1 of [ADR 0279](0279-titles-before-a-released-film-is-judged-absent.md).
**Superseded by:** None

## Context

The card requires core, credits and localization of a new Watchlist Film within ten minutes of Sync. A Film added on 2026-12-23 had core but no director, cast or Russian title eight hours later. Credits were never addressed, so they waited in the ordinary queue behind every Film without core ([ADR 0282](0282-films-without-core-go-before-all-other-film-work.md)). Titles were addressed only while the showings occurrence was unsettled, and its receipt had already settled.

## Decision

1. **Recent add.** A Film whose trusted `letterboxd` id was `added` by a Watchlist snapshot committed in the last 72 hours, and is still a member. It is derived at read time from `watchlist_change`; nothing is stored.
2. A recent add is addressed, with or without an unsettled occurrence, while it has a first core outstanding, a never-fetched TMDB or Wikidata title, or runnable credits. Its addressed pick runs `core`, `localization` and `credits`. Other addressed picks keep ADR 0279.
3. Retry times, held and `needs_attention` rows, redirects and identity disagreements are respected. The showings receipt does not wait for credits.
4. An addressed pick counts as one turn of the one-in-eight share of ADR 0282, however many units it commits.

**Why 72 hours.** It equals the existing source fallback, so a credit gate that opens only by that fallback opens inside the window. It also outlives a day of outage or a late deploy. Older work is ordinary work.

**Bounds.** The newest 50 snapshot versions, 200 added changes and 50 Films. A large cast hands over between Person units by the existing statement and request budgets and resumes from D1.

## Alternatives considered

Keeping the receipt pending until credits are stored would delay "showings" on unrelated work. Ordering all credits ahead of the core backlog would reverse ADR 0282.

## Consequences

Films without core wait while the credits of recent adds run. A bulk add is bounded by the same limits; adds past them are ordinary work. No migration, table, index or flag. One or two indexed reads per pick.

## Recovery and migration boundary

Code rollback restores ADR 0279; no data is converted. This record authorizes no manual write or run.
