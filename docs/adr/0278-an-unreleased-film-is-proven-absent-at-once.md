# ADR 0278: An unreleased Watchlist Film is proven absent at once

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/1970#issuecomment-7985274397): a Film with a year later than the current one, or with no year, immediately gets "no showings".
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg)
**Supersedes:** None. It amends decision 6 of [ADR 0232](0232-watchlist-admission-wakes-discovery.md) for unreleased Films only.
**Superseded by:** None

## Context

ADR 0232 decision 6 asks for showings or a positively established absence within ten minutes, and the lookup it delivered never proves absence. A Film that is not released has no candidate to find, so its receipt stayed `pending` (`showings_unknown`) with a ceiling breach and no end.

## Decision

1. A Film is **unreleased** when its `film_metadata` row has a year later than the current calendar year in Europe/Madrid, or has no year. A missing metadata row is not "no year".
2. For an unreleased Film a complete lookup with no positive showing is a proven absence. An unverified observation that only shares a title cannot be a showing of that Film and does not keep the receipt open.
3. The receipt still waits when the identity is unresolved or moved, the core metadata is not usable, the lookup is incomplete or failed, a showing held for the Film is not proven by the binder, or a verified observation of this Film could not be assigned.
4. Released Films are unchanged by this record.
5. Showings are served by the read-time join and never read this receipt, so an `absent` receipt hides nothing that a later publication holds.

## Alternatives considered

Keeping every Film without a showing `pending` was rejected by the owner: the state has no exit for a Film that cannot be on television yet.

## Consequences

A rerelease or a festival broadcast of a Film stored with a later year, or with no year, is reported `absent` until a publication holds its showing. No statement is added to the lookup except that the year read now also tells a missing row from a missing year. No migration.

## Recovery and migration boundary

Code rollback stops new `absent` settlements. Settled receipts stay settled and are not rewritten. Pending receipts settle through the ordinary retry; this record authorizes no manual write or run.
