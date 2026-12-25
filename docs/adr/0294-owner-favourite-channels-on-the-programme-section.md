# ADR 0294: favourite channels are a typed owner relation shown as a block of «Программа»

**Status:** Accepted  
**Original decision date:** 2026-12-24  
**Recorded at:** 2026-12-24  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2144#issuecomment-8035010934  
**Related work:** [AIR-1010](https://trello.com/c/1VDS1F1c)  
**Supersedes:** None. It adds to the sidebar of [ADR 0288](0288-programme-section-shows-one-channel-with-compact-cards.md) decision 2 and amends the default channel of its decision 3.  
**Superseded by:** None

## Context

The owner browses «Программа» one channel at a time and returns to the same few channels. On 22 December 2026 the owner asked for a separate «Избранное» category, as its own stage. On 24 December 2026 the owner chose, in the design session, where the control sits and what an empty favourite shows (decisions 2 and 4).

Code facts this design rests on: a Channel is `epg_channel.channel_id`, the XMLTV id; a re-import upserts Channels and never deletes one; category and policy are separate columns. A guide channel is the `channel_id` of published show rows and need not have an `epg_channel` row (catalog registration is best-effort). `epg_channel` holds owner policy and category, but no existing table stores an owner preference for a Channel: `filter_preset` holds named filter sets behind its own authority marker, `film_anticipation` and `started_mark` relate to Films.

## Decision

1. **Relation.** A new STRICT table `channel_favourite(channel_id TEXT PRIMARY KEY CHECK (length(channel_id) BETWEEN 1 AND 100), added_at TEXT NOT NULL)`. The key is the XMLTV id itself; there is no foreign key, so every channel the guide shows can be a favourite. Presence is membership. It copies no Channel fact and does not depend on category, policy, programme shows or filters. No authority marker, no R2 copy, no producer, no Event. The migration number is assigned by the owner when implementation starts.
2. **Control.** One star beside the channel name above the feed adds or removes the selected channel. The tree has no star buttons.
3. **Category** (amended by Amendment 1). «Избранное» is the first category of the tree, under «Все каналы», collapsible like the others, its channels ordered by name. A favourite stays in its own category too. «Все каналы» counts each show once. The channel search narrows «Избранное» as well. Both rows of the selected channel and both of their category headers are marked; «Избранное» is open by default, and the channel's own category still opens as before.
4. **Empty favourite.** A favourite with no show under the current filters is not listed, as any other channel (ADR 0288 Amendment 1); the selected channel stays listed. «Избранное» with no listed channel is hidden. Membership is kept.
5. **Entry.** `/guide` without `?channel` still opens the remembered channel when the index lists it. Otherwise it opens the first listed favourite, else the first channel of the first category. That default choice waits until the favourites read has succeeded or failed, so a slow read cannot make another channel the remembered one.
6. **API** (owner-only Access, the Worker route like `/api/anticipated`):
   - `GET /api/channel-favourites` → `{contract:'channel-favourites/1', items:[{channelId, addedAt}]}`; reads only.
   - `POST /api/channel-favourites` with exactly `{channelId, favourite}`; same `Origin`, `application/json`, bounded body. Adding twice keeps the first `added_at`; removing an absent row succeeds. The id is a string of 1 to 100 characters, otherwise `400`. The answer states the resulting membership.
7. **Failure.** While the list is loading or cannot be read (including before the migration is applied) there is no «Избранное» category, the star is disabled and says why, and the rest of the section works. It is never shown as «not favourite». A failed write restores the previous state and can be retried. Nothing deletes a row except the owner's removal.
8. **Consistency.** The list is read on page load, on return to a visible tab and after each write, so another device's change arrives without a reload. The guide index and card routes do not change.

## Amendment 1 (2026-12-25, AIR-1137)

**Status:** Accepted, 2026-12-25. **Approval source:** [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2215#issuecomment-8050427538)

«Избранное» is not a collapsible category. It is a framed block under «Все каналы», above the «Категории» heading, always open, with no header total. The selected channel's rows are marked in the block and in its own category, and only that category's name is marked. The rest of decisions 3 and 4 stands: ordering by name, the search, the counts, and hiding the block when it lists no channel.

## Alternatives considered

- A star in every tree row: marks a channel without opening it, but adds a control to every row and is easy to hit by mistake on a phone. The owner chose the heading.
- Listing empty favourites with «0»: keeps the set visible, but brings back the zero rows the owner asked to remove. The owner chose to hide them.
- Browser storage: not cross-device; rejected by the card.
- A column on `epg_channel`: mixes the owner preference into the Channel row that import and Admin write.
- A generic preference document: a second mutable JSON authority for a relation.

## Consequences

One small table, one route and one sidebar category. A provider that changes a channel's id leaves the old favourite with no shows. It is not listed, so it can be removed only by opening `/guide?channel=<old id>`; otherwise the row stays, harmless and invisible. The new id is added by hand. No automatic matching by name.

## Recovery and migration boundary

The migration is additive and compatible; it may be applied before or after the code (before it, decision 7 applies). Applying it needs its own owner operation approval; merge and deploy do not authorize it. Rollback is a code revert; the table and its rows stay. This record authorizes no migration apply, production write, flag or Task.

## Implementation breakdown

1. Migration file `channel_favourite` and schema contract (number from the owner).
2. Store, `GET`/`POST` route and [API reference](../reference/api/guide.md), with tests of repeated add and remove, a channel without a catalog row, origin and body refusals, `HEAD` and the read side-effect audit of ADR 0107 (`tests/get-write-audit.mjs`), and the unavailable answer before apply.
3. Sidebar category and heading star with tests (re-import, category change, no shows, filters, failure) and Visual QA.
4. Owner-approved apply and visual acceptance.

Mockup: [0294-favourite-channels-mockup.html](assets/0294-favourite-channels-mockup.html).
