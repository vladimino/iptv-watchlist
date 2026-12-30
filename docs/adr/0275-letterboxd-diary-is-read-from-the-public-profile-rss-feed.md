# ADR 0275: The Letterboxd Diary is read from the public profile RSS feed

**Status:** Accepted  
**Original decision date:** 2026-12-22  
**Recorded at:** 2026-12-22  
**Approval source:** [Product Owner decision of 22 December 2026, recorded on PR #1941](https://github.com/vladimino/iptv-watchlist/pull/1941#issuecomment-7968164370)  
**Related work:** [AIR-951](https://trello.com/c/8afyVxpR); [ADR 0049](0049-letterboxd-diary-viewing-history.md); [ADR 0067](0067-diary-recent-window.md); [ADR 0260](0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md)  
**Supersedes:** When accepted and switched: [ADR 0067](0067-diary-recent-window.md) and [ADR 0049](0049-letterboxd-diary-viewing-history.md) in part (the HTML Diary page as the source; ADR 0067 decision 2, the first page row gives the rating); [ADR 0260](0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md) decision 1 in part (the URLs of the `letterboxd:diary` class)  
**Superseded by:** None  
**Amended by:** [ADR 0292](0292-letterboxd-archive-import-is-one-server-side-job.md) (Accepted 2026-12-24; [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2121#issuecomment-8031070982)): decision 3, so that a feed viewing takes one over from a `day:` entry of the same Film and date, once the delivering slice switches. Its [amendment of 2026-12-28](0292-letterboxd-archive-import-is-one-server-side-job.md#amendment-2026-12-28-a-film-absent-from-the-archive-loses-its-marks) (Accepted 2026-12-28, AIR-1224; [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2466#issuecomment-8147614972)) also removes stored viewings of a Film the archive no longer holds. The [amendment of 2026-12-30](#amendment-2026-12-30-a-tv-item-is-a-viewing-of-the-film-that-holds-its-tv-id) (**Accepted** 2026-12-30, AIR-1302; [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2622#issuecomment-8234236206)) changes the TV sentence of decision 4. A second [amendment of 2026-12-30](#amendment-2026-12-30-a-replaced-movie-id-names-the-successor-film) (**Accepted**, same decision record) records a viewing under a replaced movie id.

## Context

Letterboxd has answered the Worker's Diary page request with a Cloudflare challenge in the slots since 14 December 2026, so no viewing has been stored since then. The Watchlist is read normally.

On 22 December 2026 the Product Owner requested the profile feed `https://letterboxd.com/<user>/rss/` from their own machine with a plain `curl`:

- `HTTP 200`, `application/rss+xml`, no `cf-mitigated`.
- 10 entries, watched 13 to 22 December. `?page=2` and `?limit=50` returned the same 10.
- The inspected entry states the watched date, star rating, re-watch marker, film title, year, TMDB movie id, a film link with the slug, and `guid` `letterboxd-watch-<number>`. It states no Letterboxd film id (`lid`).
- The `guid` number equals the stored `viewing_id` for all three entries that both the feed and `personal_viewing` hold.

This was observed from one client outside Cloudflare. It does not show how Letterboxd answers the Worker. Letterboxd does not document the feed.

## Decision

1. **Source.** The routine Diary read of a slot is one `GET` of the profile RSS feed, in place of the HTML Diary page. It uses the same slot, timeout, no-redirect rule and cooldown coordinator.
2. **Entries and keys.** Only items with `letterboxd:watchedDate` are viewings; other items are ignored. The `guid` number of a `letterboxd-watch-` item is the viewing id and keys the entry as today. Whether the number of a `letterboxd-review-` item is the viewing id is not verified.
3. **One added merge rule.** Before merging, stored entries of the same Film and watched date are looked up across both key bases (`viewing:` and `day:`). A feed item whose key is not stored is a conflict, and changes nothing, when that Film and date already have a `day:` entry, or when it is a review item and they have any entry. All other merge rules stay.
4. **Identity is the canonical Film, not the `lid`.** `tmdb:movieId` is resolved to `film.id` through the trusted, non-conflicting TMDB claim. The viewing and its rating or watched fact are stored by `film.id`; the `lid` is filled when the Film has one and is otherwise empty. This is new code: a TMDB lookup, and history and fact writers that no longer drop a row without a `lid`. A movie not yet known is admitted through canonical Film admission from the verified TMDB movie. No Letterboxd film page is read. A TV item, or a movie that cannot be resolved or admitted, is not stored: the run counts it, it is retried while it stays in the feed, and no identity is guessed from a title or slug.
5. **Rating order.** The feed order is not documented. Among items of one Film and date, the rating of the highest viewing id that shows one is the rating, in place of the first Diary page row.
6. **Window and gaps.** The feed is a window of the latest entries (10 observed), with no paging. When the history is not empty and no viewing id in the feed is already stored, the entries are stored, the read succeeds, and the slot's ratings Event records `feed_gap` with the dates, so the fact survives later runs. A gap is filled from the owner's export. Absence from the feed proves nothing, and an edit of an entry that has left the window is not seen.
7. **Cooldown class, shipped with the probe.** `/<user>/rss/` belongs to `letterboxd:diary`. Under `enforce` with isolation `on`, a plain header challenge on it writes the Diary class row and does not stop the Watchlist; every other signal stays general, as today. A refused probe therefore also suppresses that slot's Diary page read.
8. **No bypass.** A challenge or refusal on the feed is reported as `blocked`, as today. No header, address or browser imitation is added.

## Delivery order

1. **Probe**, with decision 7. The slot requests the feed once before the Diary page, stores nothing from it and writes one sanitized `upstream_request` receipt.
2. **Switch**, only after a natural slot shows that the Worker receives the feed. If it does not, the source is not switched.
3. **Retire** the HTML Diary request and its row parser after the switched read is accepted. The merge functions that `src/personal-diary.js` loads from the same file stay.

Not decided here: the official Letterboxd API, and a routine import of the owner's export.

## Alternatives considered

- **Keep reading the Diary page.** It stays challenged, with no known end.
- **Owner export import.** Complete history, but manual each time. It remains the way to fill a gap.
- **Official API.** Needs Letterboxd approval; availability and timing are unknown.

## Consequences

Diary updates can return without imitating a browser. The window is smaller than the page read before (10 against 50), so a bulk back-dated log or many missed slots can exceed it. The source depends on an undocumented feed format; an unreadable feed fails the run and keeps the stored history. The probe adds one Letterboxd request per slot until the switch.

## Recovery and migration boundary

No schema change is intended (`personal_viewing.identity_lid` already allows no value) and no data rewrite. Code rollback restores the Diary page read; viewings already stored from the feed stay and share the same keys. A feed viewing without a `lid` stays attributed by `film.id`. This ADR authorizes no manual run, cooldown change, flag or data write.

## Evidence

- **Original decision:** [AIR-951](https://trello.com/c/8afyVxpR) concept brief of 22 December 2026
- **Implementation:** step 1 (probe) delivered; step 2 (switch) delivered; step 3 (retire the HTML Diary request and row parser) in the repository, not yet merged or deployed
- **Dated verification:** the owner's requests of 22 December 2026, about 21:49 Europe/Madrid, as summarized in Context
- **Uncertainty:** the Worker's access to the feed; `letterboxd-review-` and TV items; the size of the window over time

## Amendment 2026-12-30: a TV item is a viewing of the Film that holds its TV id

**Status of this amendment:** Accepted 2026-12-30 (option: the amendment as presented, including viewing only for a series Film without a Letterboxd id)  
**Approval source:** [Product Owner decision of 30 December 2026, recorded on PR #2622](https://github.com/vladimino/iptv-watchlist/pull/2622#issuecomment-8234236206)  
**Related work:** [AIR-1302](https://trello.com/c/Fx9hYrHE); [ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md), [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md), [ADR 0327](0327-the-owner-corrects-a-film-from-tmdb-movie-to-tmdb-tv.md)

Decision 4 stores no TV item, although the catalogue already held Films known by a TMDB TV id when this record was accepted (ADR 0057, ADR 0262). The feed therefore never records a viewing of such a Film; only the owner's export brings it. On 30 December 2026 the Product Owner chose to save series viewings too.

**Decision.** It replaces the TV part of the last sentence of decision 4.

1. A TV item whose `tmdb:tvId` is held by a trusted, non-conflicting `tmdb_tv` claim is a viewing of that Film. The claim must be the only claim of that TV id, of any trust, and the Film must not be merged away. The entry has the same keys, merge rules and writer as a movie item. As for a movie, a stored entry of the item's viewing id names the Film first, and a removed Film receives the viewing like every personal fact that arrives after a removal (ADR 0311).
2. A TV item admits nothing and asks TMDB nothing. One that names no Film this way is not stored: the run counts it as `tv`, and it is tried again while it stays in the feed.
3. The watched and rating facts of a TV viewing are written through the Film's Letterboxd id. **A Film without one gets the viewing only, no watched mark and no rating**: the fact writer of this read names a Film by its Letterboxd id or its movie id. This narrows decision 4 for such a Film.
4. A TV viewing already names its Film, so the Letterboxd page check of an id without a movie id is not run for it.

A movie item under a replaced or retired movie id is unchanged by this amendment.

**Alternatives.** Keeping decision 4 leaves series viewings to the next manual import. Admitting a Film from a TV item would make every watched series a catalogue entry, which was not asked.

**Consequences.** It applies from the delivering release to the items the feed still holds; older ones come from the owner's export. No schema change and no data rewrite. A code revert stops new TV viewings and keeps the stored ones.

## Amendment 2026-12-30: a replaced movie id names the successor Film

**Status of this amendment:** Accepted 2026-12-30 (option: record the viewing)  
**Approval source:** [Product Owner decision of 30 December 2026, recorded on PR #2622](https://github.com/vladimino/iptv-watchlist/pull/2622#issuecomment-8234236206)  
**Related work:** [AIR-1302](https://trello.com/c/Fx9hYrHE); [ADR 0305](0305-a-dead-tmdb-movie-id-moves-to-its-imdb-proven-successor.md)

**Decision.** It extends decision 4.

1. A movie item whose TMDB movie id no `tmdb` claim names, and which exactly one Film left for a successor movie (ADR 0305, kept as `tmdb_dead`), is a viewing of that Film. The successor must be that Film's trusted movie claim, held by no other claim row. The viewing and its watched and rating facts are written as for any movie item under the successor id. A removed Film receives them too (ADR 0311).
2. It does not cover an id the owner retired for a TV id (ADR 0057), a successor that is a TV id (ADR 0327), or an id more than one Film left or claims. Such an item stays unstored, and no second Film is made.
3. The old id is not claimed again and no identity is written.

**ADR 0305.** Its amendment of 2026-12-26 says that a later read of a Letterboxd page still naming the old id writes nothing. That concerns admission and identity and stays: this read writes no claim, admits nothing and does not bring the old id back. It writes only the owner's personal facts, on the successor Film.
