# ADR 0333: The owner corrects the title match of one airing, and every press is kept as evidence

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-31  
**Approval source:** not documented  
**Related work:** [AIR-1318](https://trello.com/c/ZkTiqyef); measurement [AIR-1229](https://trello.com/c/qvObf3jD)  
**Supersedes:** None. Amends in part, on acceptance: [ADR 0142](0142-epg-owned-generation-addressed-discovery-slots.md) (the writers of published show rows), [ADR 0298](0298-airing-history-is-one-compact-row-per-broadcast-slot.md) (history rows of a refused match are removed or replaced), [ADR 0284](0284-programme-section-choose-films-by-tv-channel.md) (the guide says which shows are title matches)  
**Superseded by:** None

## Context

The EPG scan attaches a showing to a Film by its title (`basis` `title_year`, `title_unique`, `title_duration`). Such a showing has no Discovery record, so the owner cannot correct it. The same title can mean different Films on different channels, and an original and a remake can both air on one channel.

The owner decided on 31 December 2026: the correction belongs to «Программа»; it applies to **one airing** (this channel, this time) and never to a title or a channel; the owner picks the right Film or only detaches; a later repeat may attach again; the Discovery correction is unchanged; and every press is kept, so that choosing the right version can be studied later.

The published show rows keep the channel, start, end, EPG title, basis and match reason. The rest of the XMLTV record is discarded by the scan and the raw feed is not stored.

## Decision

Two contracts with different lifetimes: the **answer** for one airing, and the **record** of a press.

### 1. The record of a press

1. Every press appends one row to a new D1 table that refuses `UPDATE` and `DELETE`. It holds: the time; the channel id and name; start and end; the EPG title; basis and match reason; the refused Film (`film.id` and the row's source references); the chosen Film, a detach, or a withdrawal of an earlier answer; and a copy of the airing context of section 4, or the fact that none was available. A retry that repeats the newest press of an airing appends nothing.
2. The record is **evidence only**. No resolver, scorer, identity claim, alias list, matching rule or other airing reads it. It is not written to the identity evidence ledger. A matching rule built from these records is a separate analysed change with its own owner decision.
3. It is kept indefinitely and read by an authorized read-only D1 query. No page or tool is added for reading it. EPG texts are provider data and stay out of the repository and logs.

### 2. The answer

4. The answer of an airing is computed, not stored a second time: it is the newest press that matches the airing, while the airing can still be published (end later than 72 hours ago). No second table, state or cleanup job exists. After that the press has no effect on any read or publication.
5. **The same airing** after a sync means: same channel id, identical EPG title, and intervals that overlap by more than half of the shorter one. So a shifted start keeps the answer. A later repeat, the same title on another channel, an adjacent broadcast and a renamed programme do not match.
6. **Detach** removes from that airing the title-matched rows of the refused Films, recognised by `film.id` or by the recorded source references. The airing then has no Film. It does not become a Discovery observation, because that would carry an answer to the whole title. If the feed later attaches a Film that was not refused, that Film is shown.
7. **Choice** removes the title-matched rows of the airing and writes one row for the chosen Film with the airing's times, EPG title and source references. It is stored as an assigned row (`basis = 'discovery'`) so that existing readers serve it for members and non-members; its `match_reason` marks an owner answer and is never an observation key, so Discovery neither deletes it nor treats it as a record. The chosen Film is an existing catalog Film with a trusted TMDB movie id, the key that Discovery rows use.
8. A choice is applied only over a title match or an earlier owner row of that airing. It never creates an airing: if a later sync no longer attaches anything there by title, the airing shows nothing.

### 3. Where the answer is applied

9. **At the press**, one D1 batch appends the record and corrects the stored facts of that airing: show rows of every retained generation and the `airing_history` row. It marks the rarity projection of both Films stale. The batch writes nothing unless the published authority is `d1` and `open` and the pinned run still holds the addressed row. It moves neither the programme generation nor the Discovery generation.
10. **At publication**, the batch that moves the pointer (and the same-run replacement) applies the live answers to the rows it has just copied, in the same transaction. A press therefore commits either before that batch, which then applies it, or after it, on the new run. No new lease is needed.
11. **At read**, only the reads that compose showings from the sealed programme document apply the same rule to it, in the completed read. The sealed document is not rewritten. Row readers (guide, Film page, Finds, Watchlist availability, availability and prediction priority, rarity, history readers) need no filter.
12. Withdrawing an answer appends a press. Rows removed earlier are not restored; the next publication matches the airing again.

### 4. Airing context

13. For each title-matched showing the publication keeps one bounded copy of the context that the scan would discard: the XMLTV `programme` record as received (at most 4 KiB) and the ids of the same-title candidate Films. It lives in a second new table keyed by channel and start, holds only the current programme window, is replaced by later publications and is written best-effort: it never blocks a publication. It is never part of the programme document. It exists only to be copied into a press.
14. The scan reads title, description and categories today. Which other fields this provider sends (year, episode, credits) is not established; keeping the raw record avoids choosing in advance.

## Alternatives considered

- **Filtering in every reader.** About ten statements would each need the same anti-join, and history would keep the wrong Film.
- **Reusing an existing store.** A published row cannot hold a refusal and is replaced or pruned. Discovery decisions are keyed by a title observation, which is wider than one airing. The identity evidence ledger (ADR 0213, 0215) states relations between source entities that resolvers consume, has no airing subject and no EPG context. The event history is owner-visible news. `owner_settings` is configuration. So a migration is needed.
- **A separate table of current answers.** It would repeat the newest press and need its own cleanup.
- **No context table: columns on show rows.** Repeats the text in every retained generation. Fetching the feed at press time is an external read of a large file, and the programme may have changed.
- **A Film-wide, title-wide or channel-and-title rule.** Rejected by the owner.

## Consequences

- The wrong Film loses that airing at once everywhere the rows are read, including its history. Its airing history is rewritten by an owner action, which ADR 0298 did not allow.
- Notifications already issued are not retracted, and the episode state of the refused Film is not rewound, so its next real showing within the episode gap may not be announced as new. The chosen Film is notified by the ordinary reconciliation.
- A compatibility mirror of the programme may show the earlier match until its next reconciliation.
- Cost: a press writes one record row (at most a few KiB) and corrects a few rows. The context table holds about one row per title-matched showing of the window (about 2,000, at most about 8 MiB) and writes only changed rows. Neither is material on Workers Paid. Memory of the scan with the kept records must be measured in implementation.

## Recovery and migration boundary

One new numbered migration (two tables; the number is not reserved here) with a separate owner approval for its apply. While the tables are absent, no press is offered and publication is unchanged. After a code revert the next publication matches by title again and the records stay. Removed history rows of past airings are not restored by a revert. This ADR authorizes no production operation.

## Evidence

- **Original decision:** owner answers of 31 December 2026 (card AIR-1318)
- **Implementation:** none; design only
- **Dated verification:** not recorded
- **Uncertainty:** how often the provider shifts start times or edits titles between syncs, and which XMLTV fields it sends, were not measured

## Follow-ups

Study of the recorded presses once enough exist.
