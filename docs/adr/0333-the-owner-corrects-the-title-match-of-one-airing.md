# ADR 0333: The owner corrects the title match of one airing, and every press is kept as evidence

**Status:** Accepted  
**Original decision date:** 2026-12-31  
**Recorded at:** 2026-12-31  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2648#issuecomment-8251945096  
**Related work:** [AIR-1318](https://trello.com/c/ZkTiqyef); measurement [AIR-1229](https://trello.com/c/qvObf3jD)  
**Supersedes:** None. Amends in part: [ADR 0142](0142-epg-owned-generation-addressed-discovery-slots.md) decisions 2 to 4 (a new row provenance, a new writer of show rows, an occupied airing), [ADR 0298](0298-airing-history-is-one-compact-row-per-broadcast-slot.md) decision 5 (history rows may be removed or replaced by this owner action), [ADR 0322](0322-airing-rarity-is-a-derived-per-film-projection.md) section 5 (a single-batch history writer), [ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md) decisions 3 and 8 (adding and undoing a missing Film without an observation), [ADR 0284](0284-programme-section-choose-films-by-tv-channel.md) (the guide says which shows the owner can correct)  
**Superseded by:** None

## Context

The EPG scan attaches a showing to a Film by its title (`basis` `title_year`, `title_unique`, `title_duration`). Such a showing has no Discovery record, so the owner cannot correct it. By the current scan only a Film of the run's Watchlist list is attached this way; a catalog-only match goes to Discovery. The stored rows were not checked for this, and the decision does not depend on it.

Owner direction of 31 December 2026: the correction is made in «Программа» and applies to **one airing**, never to a title or a channel; the right Film is picked from the catalog or from TMDB, or the airing is only detached; a wrong airing may be removed or replaced in the permanent history if the previous row is kept; a chosen Film outside the Watchlist with a high prediction appears among the Finds; a press can be undone immediately, with no list of past answers; every press is kept for later study.

## Decision

### 1. The press record

1. Every press and every undo appends one row to a new D1 table that refuses `UPDATE` and `DELETE`: time; channel; start and end; the answer anchor (channel and first answered start); EPG title; basis and match reason; the refused Film; the chosen Film or a detach; whether this press added the Film; the airing context of section 5, or that none was available; and the show rows of the pinned run and the history rows it removed. A retry of the same press appends nothing.
2. The record is **evidence only** for matching. No resolver, scorer, identity claim, alias, matching rule or other airing reads it, and nothing is written to the identity evidence ledger. A matching rule built from it is a separate change with its own owner decision.
3. It is kept indefinitely and read by an authorized read-only D1 query.

### 2. The answer of an airing

4. The answer is computed from the record, not stored again. It folds the presses of one airing that were not undone: the refused Films are all of them together (detach A, then B, does not bring A back; choosing a refused Film explicitly un-refuses it), and the newest press gives the choice or the detach. It applies while the airing can still be published (end later than 72 hours ago).
5. **The same airing** in a later run: same channel id; the same normalized title as the scan computes it, and the same year when both state one; a start that differs from the first answered start by at most 30 minutes and by less than half the airing's length. The nearest such start wins, and an answer claims one showing. Limits: a larger shift loses the answer; a rearranged schedule that puts another broadcast of the same title at the answered time cannot be told apart.
6. **Detach** leaves the airing without the refused Films. It does not become a Discovery observation. A title match to a Film that was not refused is shown.
7. **Choice** replaces the title match with one row of a new provenance, `basis = 'owner'`, never `discovery`. Its storage key follows ADR 0142 decision 4: the member id for a Watchlist member, else `tmdb_<id>`, never both. Its source references and `canonical_film_id` are the chosen Film's own trusted claims. Each publication derives them again from the chosen `film.id` (redirects followed); a Film without a trusted movie id or removed from the catalog is not shown, and the refusals stay.
8. A **choice** is written from the scan's slot: whenever the scan reads a programme that is the airing of a live choice, whatever title matching decides for it (nothing, `identity_collision`, uncertain or a Discovery candidate), except on a `deny_all` channel or a slot contested by two programmes. Only a **detach** depends on a title match.

### 3. Choosing a Film

9. The offered Films are catalog Films with a trusted TMDB movie id, and TMDB movies; a television work is not offered. A Watchlist member needs no catalog record. Any other Film without a current catalog record (`discovery_admission`) gets one first by the admission steps and refusals of ADR 0313, with no observation and no identity decision, so every reader can present it and it takes the ordinary lifecycle (metadata, credits, prediction). The added Film gets **only TMDB titles**: the EPG title is not learned as an alias. It is otherwise an ordinary catalog candidate for other airings by those titles, so it can match them or make a title ambiguous.

### 4. Where the answer is applied

10. **At the press**, one D1 batch appends the record, removes the refused title-matched and owner rows of that airing from every retained generation and from `airing_history` (including rows captured at a shifted start), writes the owner row, puts the chosen Film into history if a history row was removed, raises the rarity `repair_epoch` and marks both Films `stale`. It is refused while `repair_run` is set, when the published authority is not `d1` and `open`, or when the pinned run no longer holds the addressed row. It moves no programme or Discovery generation. When a Film is added, that it was added is recorded before the admission, as in ADR 0313 decision 5.
11. **Undo** appends a row and in the same batch removes the owner row of that press from every retained generation and from history, and restores the recorded rows into the pinned run and history where the airing is free. Older generations are not refilled; a later publication matches again. When that press added the Film, the Film is then removed too (ADR 0311), under the conditions of ADR 0313 decision 8, another live answer choosing it counting as another owner answer; a refused removal leaves the Film and says why.
12. **At publication** (pointer move and same-run replacement) the live answers are applied to the new rows inside the same batch by unconditional statements over exact rows: **no assertion about presses, so a press can never make a publication fail**. If the batch fails with them, it is retried without them. After the commit, presses newer than those read (or all of them after such a retry) are applied to the new run by the press path. A press that commits after the pointer move applies itself. A failure of this catch-up is logged and the next publication applies the answers.
13. Discovery's conditional insert treats an airing with a live answer as occupied.
14. **Readers.** These accept `owner` wherever they accept `discovery` as a row that serves a Film outside the sealed document: the completed programme read and its keyed form, the assigned-shows signature (prediction queue), the Finds candidates and page and the `find` field of the slot analytics, so a chosen non-Watchlist Film with a high prediction is a Find. The completed read also applies the refusals to the sealed document, which is not rewritten. Guide, by-film availability, Watchlist, notifications, rarity and history read rows whatever their basis. Film-page Discovery records, Discovery's own deletes and replay counts keep reading `discovery` only. The guide marks title-matched and owner rows as correctable, so a choice can be changed.
15. The newest press number joins the keys of the kept assigned rows, the Finds candidates and the guide epoch, so a press shows without waiting for their hour.

### 5. Airing context

16. The scan discards everything but title and times for a title match. From the first release it keeps for those showings what the XMLTV record carries of: title, sub-title, description (bounded), categories, date (year) and episode number, plus the same-title candidate Films; at most 2 KiB each, never in the programme document. A second new table keyed by channel and start holds them. The scanning step writes it itself, best-effort and only changed rows, so no context passes between Workflow steps; the same write deletes rows whose airing ended more than 72 hours ago.
17. Today's parser reads title, description, categories, episode number (for screening only), channel and times. Which of the other fields the provider sends is not established. The raw record is not kept.

### 6. Failure

18. Both tables are probed (three with Amendment 1). While they are absent, nothing is offered and publication is unchanged. A press that cannot read or write them is refused whole. Publication and the completed read never fail because of this feature: unreadable answers or a failed context write are logged and skipped, and the next publication applies the answers.

## Alternatives considered

- **`basis = 'discovery'` for a choice.** It would break the rule that such a row has an observation key and a verified decision, and mislead the film page correction and replay coverage.
- **Filtering in every reader.** Many anti-joins, and history would stay wrong.
- **An existing store.** Published rows are replaced or pruned; Discovery decisions are keyed by a title observation; the identity evidence ledger (ADR 0213, 0215) is consumed by resolvers and has no airing subject; `owner_settings` is configuration. So a migration is needed.
- **A separate current-answer table.** It repeats the record.
- **Keeping the raw XMLTV record.** More memory in the EPG steps and more writes, without a shown need.
- **A title, channel or channel-and-title rule.** Rejected by the owner.

## Consequences

- Notifications already issued are not retracted and the refused Film's episode state is not rewound, so its next showing within the episode gap may not be announced as new.
- A compatibility mirror of the programme may show the earlier match until its next reconciliation.
- A Film added from TMDB can change how other airings match, through its TMDB titles only.
- Adding a TMDB Film needs the Discovery lease, so it can be refused as busy.
- Cost: a few rows per press; about 2,000 context rows (at most about 4 MiB). Scan memory and daily writes are measured in implementation.

## Recovery and migration boundary

One new numbered migration (two tables, three with Amendment 1; number not reserved) whose apply needs a separate owner approval. After a code revert the next publication matches by title again; the records stay and removed history rows of past airings are not restored automatically. This ADR authorizes no production operation.

## Evidence

- **Original decision:** owner answers of 31 December 2026 (card AIR-1318); [acceptance](https://github.com/vladimino/iptv-watchlist/pull/2648#issuecomment-8251945096)
- **Implementation:** AIR-1318 in four slices: [#2656](https://github.com/vladimino/iptv-watchlist/pull/2656) (migration 0125 and airing context), [#2663](https://github.com/vladimino/iptv-watchlist/pull/2663) (detach and undo), [#2671](https://github.com/vladimino/iptv-watchlist/pull/2671) (choice from the catalog), [#2676](https://github.com/vladimino/iptv-watchlist/pull/2676) (a Film that has to be added)
- **Dated verification:** not recorded
- **Uncertainty:** provider start shifts and title edits, the XMLTV fields sent, and whether admission without an observation needs a change of the admission entry were not verified

## Follow-ups

Study of the recorded presses once enough exist.

## Amendment 1 (2026-12-31): the record that a Film is being added has its own table

**Status:** Accepted (owner), 2026-12-31. **Approval source:** [owner decision record](https://github.com/vladimino/iptv-watchlist/pull/2656#issuecomment-8254668832). Selected: a third table for the record made before the admission; dropping the record-before-admission requirement was rejected. The decision authorizes no apply.

Decision 10 requires that "this press added the Film" is recorded before the admission, as in ADR 0313 decision 5, so that it survives a failure between the admission and the press record. The press table is append-only and takes a row only for a finished press or undo, and the Discovery intent of ADR 0313 belongs to an observation, which an airing does not have.

- The migration has a third table, `airing_press_intent`, append-only: request, answer anchor (channel and start), TMDB movie id, whether the Film is added, time.
- A press that may add a Film writes it under the Discovery lease before the admission; if it cannot be written, nothing else is written. A repeat of the same request reads it and does not recompute it. The press record carries the same request id.
- A new request for the same airing and movie keeps "added" from an earlier intent that has no press record, so «Отменить» can still remove the Film (the counterpart of ADR 0313 decision 7).
- Where this record says two tables (decision 18, the migration boundary), all three are meant.

