# ADR 0275: The Letterboxd Diary is read from the public profile RSS feed

**Status:** Proposed  
**Original decision date:** 2026-12-22  
**Recorded at:** 2026-12-22  
**Approval source:** not documented (awaiting the Product Owner decision)  
**Related work:** [AIR-951](https://trello.com/c/8afyVxpR); [ADR 0049](0049-letterboxd-diary-viewing-history.md); [ADR 0067](0067-diary-recent-window.md); [ADR 0260](0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md)  
**Supersedes:** When accepted and switched: [ADR 0067](0067-diary-recent-window.md) and [ADR 0049](0049-letterboxd-diary-viewing-history.md) in part (the HTML Diary page as the source); [ADR 0260](0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md) decision 1 in part (the URLs of the `letterboxd:diary` class)  
**Superseded by:** None

## Context

Letterboxd has answered the Worker's Diary page request with a Cloudflare challenge in the slots since 14 December 2026, so no viewing has been stored since then. The Watchlist is read normally.

On 22 December 2026 the Product Owner requested the profile feed `https://letterboxd.com/<user>/rss/` from their own machine with a plain `curl`:

- `HTTP 200`, `application/rss+xml`, no `cf-mitigated`.
- 10 entries, watched 13 to 22 December. `?page=2` and `?limit=50` returned the same 10.
- The inspected entry states the watched date, star rating, re-watch marker, film title, year, TMDB movie id, a film link with the slug, and `guid` `letterboxd-watch-<number>`. It states no Letterboxd film id (`lid`).
- The `guid` number equals the stored `viewing_id` for all three entries that both the feed and `personal_viewing` hold.

This was observed from one client outside Cloudflare. It does not show how Letterboxd answers the Worker. Letterboxd does not document the feed.

## Decision

1. **Source.** The routine Diary read of a slot is one `GET` of the profile RSS feed, in place of the HTML Diary page. It uses the same slot, timeout, no-redirect rule and cooldown coordinator. The history, its keys and its merge rules do not change.
2. **Entries.** Only items with `letterboxd:watchedDate` are viewings. The `guid` number of a `letterboxd-watch-` item is the viewing id. Whether the number of a `letterboxd-review-` item is the viewing id is not verified: such an item that matches no stored viewing id, while the same Film already has a stored viewing on that date under another id, is a conflict and changes nothing. Other items are ignored.
3. **Identity.** The item's TMDB id is resolved through the canonical Film claims, which supply the `lid` when the Film has one. A Film not yet known goes through the existing identity resolution from the item's film link. An item that cannot be resolved, including a TV item, stays unresolved; no identity is guessed from a title or slug.
4. **Window and gaps.** The feed is a window of the latest entries (10 observed), with no paging. When a full window holds no already stored viewing id and the history is not empty, the entries are stored and the run is recorded as partial with a possible gap, not as a complete success. A gap is filled from the owner's export. Absence from the feed proves nothing, and an edit of an entry that has left the window is not seen.
5. **Cooldown class.** `/<user>/rss/` belongs to `letterboxd:diary`. A plain challenge on it writes the Diary class row under the existing rules and does not stop the Watchlist.
6. **No bypass.** A challenge or refusal on the feed is reported as `blocked`, as today. No header, address or browser imitation is added.

## Delivery order

1. **Probe.** The slot requests the feed once before the Diary page, stores nothing from it and writes one sanitized `upstream_request` receipt. The Diary page read is unchanged.
2. **Switch**, only after a natural slot shows that the Worker receives the feed. If it does not, the source is not switched.
3. **Retire** the HTML Diary request and its parser after the switched read is accepted.

Not decided here: the official Letterboxd API, and a routine import of the owner's export.

## Alternatives considered

- **Keep reading the Diary page.** It stays challenged, with no known end.
- **Owner export import.** Complete history, but manual each time. It remains the way to fill a gap.
- **Official API.** Needs Letterboxd approval; availability and timing are unknown.

## Consequences

Diary updates can return without imitating a browser. The window is smaller than the page read before (10 against 50), so a bulk back-dated log or many missed slots can exceed it. The source depends on an undocumented feed format; an unreadable feed fails the run and keeps the stored history. The probe adds one Letterboxd request per slot until the switch.

## Recovery and migration boundary

No schema change and no data rewrite. Code rollback restores the Diary page read; viewings already stored from the feed stay and share the same keys. This ADR authorizes no manual run, cooldown change, flag or data write.

## Evidence

- **Original decision:** [AIR-951](https://trello.com/c/8afyVxpR) concept brief of 22 December 2026
- **Implementation:** not delivered
- **Dated verification:** the owner's requests of 22 December 2026, about 21:49 Europe/Madrid, as summarized in Context
- **Uncertainty:** the Worker's access to the feed; `letterboxd-review-` and TV items; the size of the window over time
