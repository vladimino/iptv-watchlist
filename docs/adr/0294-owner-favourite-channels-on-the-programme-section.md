# ADR 0294: favourite channels are a typed owner relation

**Status:** Accepted  
**Original decision date:** 2026-12-24  
**Recorded at:** 2026-12-24  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2144#issuecomment-8035010934  
**Related work:** [AIR-1010](https://trello.com/c/1VDS1F1c)  
**Supersedes:** None. It adds to [ADR 0288](0288-programme-section-shows-one-channel-with-compact-cards.md).  
**Superseded by:** None

## Context

The owner browses «Программа» one channel at a time and returns to the same few channels. On 22 December 2026 the owner asked for a separate «Избранное» category, as its own stage. On 24 December 2026 the owner chose, in the design session, where the control sits and what an empty favourite shows (decisions 2 and 4).

Code facts this design rests on: a Channel is `epg_channel.channel_id`, the XMLTV id; a re-import upserts Channels and never deletes one; category and policy are separate columns. A guide channel is the `channel_id` of published show rows and need not have an `epg_channel` row (catalog registration is best-effort). `epg_channel` holds owner policy and category, but no existing table stores an owner preference for a Channel: `filter_preset` holds named filter sets behind its own authority marker, `film_anticipation` and `started_mark` relate to Films.

## Decision

1. **Relation.** A new STRICT table `channel_favourite(channel_id TEXT PRIMARY KEY CHECK (length(channel_id) BETWEEN 1 AND 100), added_at TEXT NOT NULL)`. The key is the XMLTV id itself; there is no foreign key, so every channel the guide shows can be a favourite. Presence is membership. It copies no Channel fact and does not depend on category, policy, programme shows or filters. No authority marker, no R2 copy, no producer, no Event. The migration number is assigned by the owner when implementation starts.
2–5. **Moved out of this record** (Amendment 1): the control, the listing, the empty favourite and the default channel are interface design, described in [UI and read models](../architecture/ui-and-read-models.md).
6. **API** (owner-only Access, the Worker route like `/api/anticipated`):
   - `GET /api/channel-favourites` → `{contract:'channel-favourites/1', items:[{channelId, addedAt}]}`; reads only.
   - `POST /api/channel-favourites` with exactly `{channelId, favourite}`; same `Origin`, `application/json`, bounded body. Adding twice keeps the first `added_at`; removing an absent row succeeds. The id is a string of 1 to 100 characters, otherwise `400`. The answer states the resulting membership.
7. **Failure.** While the list is loading or cannot be read (including before the migration is applied) no favourite is shown, the control is disabled and says why, and the rest of the section works. It is never shown as «not favourite». A failed write restores the previous state and can be retried. Nothing deletes a row except the owner's removal.
8. **Consistency.** The list is read on page load, on return to a visible tab and after each write, so another device's change arrives without a reload. The guide index and card routes do not change.

## Amendment 1 (2026-12-25, AIR-1137)

**Status:** Accepted, 2026-12-25. **Approval source:** [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2215#issuecomment-8050443366)

Interface design is not an architectural decision. Decisions 2 to 5 (and their alternatives) are removed from this record; the current design is described in [UI and read models](../architecture/ui-and-read-models.md). The relation, the API, the failure behaviour and the consistency rule stand.

## Alternatives considered

- Browser storage: not cross-device; rejected by the card.
- A column on `epg_channel`: mixes the owner preference into the Channel row that import and Admin write.
- A generic preference document: a second mutable JSON authority for a relation.

## Consequences

One small table, one route. A provider that changes a channel's id leaves the old favourite with no shows; the row stays, harmless. The new id is added by hand. No automatic matching by name.

## Recovery and migration boundary

The migration is additive and compatible; it may be applied before or after the code (before it, decision 7 applies). Applying it needs its own owner operation approval; merge and deploy do not authorize it. Rollback is a code revert; the table and its rows stay. This record authorizes no migration apply, production write, flag or Task.

## Implementation breakdown

1. Migration file `channel_favourite` and schema contract (number from the owner).
2. Store, `GET`/`POST` route and [API reference](../reference/api/guide.md), with tests of repeated add and remove, a channel without a catalog row, origin and body refusals, `HEAD` and the read side-effect audit of ADR 0107 (`tests/get-write-audit.mjs`), and the unavailable answer before apply.
3. Sidebar category and heading star with tests (re-import, category change, no shows, filters, failure) and Visual QA.
4. Owner-approved apply and visual acceptance.

Mockup: [0294-favourite-channels-mockup.html](assets/0294-favourite-channels-mockup.html).
