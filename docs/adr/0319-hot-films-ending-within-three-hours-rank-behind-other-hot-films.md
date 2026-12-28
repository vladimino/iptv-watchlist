# ADR 0319: A Hot Film with less than three hours of archive left ranks behind the other Hot Films

**Status:** Accepted  
**Original decision date:** 2026-12-28  
**Recorded at:** 2026-12-28  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2501#issuecomment-8162021049  
**Related work:** [AIR-1249](https://trello.com/c/50N8IaLy), [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md)  
**Supersedes:** in part, decision 6 of ADR 0245 (the order inside Hot)  
**Superseded by:** None

## Context

Inside the Hot category, ADR 0245 decision 6 keeps the earlier queue order: the Last Chance rank (deadline at most 24 hours away) first, and inside it the shortest remaining time first. A Film whose archive ends in minutes is therefore predicted before every Film that can still be watched. The priority exists so that Finds can suggest Films in time to watch them.

## Decision

A Hot Film whose availability deadline (latest show start in the hot window plus 72 hours) is **less than 3 hours** away ranks after every other Hot Film. Exactly 3 hours is still ordinary Last Chance.

It stays eligible and stays in the Hot category, so it is still selected before the Watchlist and the other categories. Among themselves these Films keep the rest of the Hot order (without the remaining-time key). Nothing else in decision 6 changes: the hot window, the categories, the 36-hour carry, F1, and the manifest composition.

The rule belongs to the selection planner (rank 2 of the `hot` relation). The retired queue document's ordering is not changed. Site availability labels and Finds filters are not changed.

## Alternatives considered

- A 12-hour threshold: offered to the owner and not chosen.
- Keep the order as it was: offered to the owner and not chosen.

## Consequences

Predictions are spent first on Films that can still be watched. A Film about to leave the archive may get its prediction after it left, while other Hot Films are waiting. No stored data, contract or cost limit changes.

## Recovery and migration boundary

Code only; reverting it restores the earlier order. No data write, flag or cutover.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2501#issuecomment-8162021049
- **Implementation:** the pull request carrying this record
- **Dated verification:** `not recorded`
- **Uncertainty:** none recorded

## Follow-ups

None.
