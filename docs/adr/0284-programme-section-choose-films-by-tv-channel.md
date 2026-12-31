# ADR 0284: A «Программа» section to choose films by TV channel, read as one window index of shows with cards by `film.id`

**Status:** Accepted  
**Original decision date:** 2026-12-23 (Europe/Madrid). Selected option: **the design as recorded below** (as presented at head `4c147e69bfc90a23f7a54c2aff237512f50d8146`)  
**Recorded at:** 2026-12-23  
**Approval source:** [Product Owner decision recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2020#issuecomment-7999086003). The UX scope was approved by the owner on 22 December 2026 on [AIR-1009](https://trello.com/c/XVycwjvf).  
**Related work:** [AIR-1009](https://trello.com/c/XVycwjvf); favourite channels are out of scope (separate card AIR-1010); [ADR 0114](0114-film-availability-lifecycle.md), [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md)  
**Supersedes:** None. It qualifies, for this section only: ADR 0114 decision 5 and the [EPG horizons](../reference/domain/epg-horizons.md) contract (decision 4 below), ADR 0248 (decision 3), ADR 0267 decision 1 (decision 2) and the four-entry navigation of the ADR 0271 amendment (decision 5).  
**Superseded by:** None  
**Amended by:** [ADR 0288](0288-programme-section-shows-one-channel-with-compact-cards.md) (decisions 1, 4, 5 and 7: one channel at a time, owner filters, compact card, navigation order); Amendment 1 below (decision 1, the wire shape of a show)

**Amended by ADR 0333:** [ADR 0333](0333-the-owner-corrects-the-title-match-of-one-airing.md) (Accepted 2026-12-31; accepted design only, not implemented) amends the guide contract: it says which shows the owner can correct (title matches and owner answers).

## Context

The owner wants to choose catalog films by TV channel. It is a film picker over the catch-up archive, not linear TV. Approved UX: a section «Программа» with two panes; a sidebar of current channels grouped by collapsible categories with channel search and showing counters; a main feed of full Film Cards, one card per show, in one chronological order, opened around now with the archive visible, extended on demand in both directions; channel selection is a filter with a permanent URL.

Facts on `main` at `7ab8279`:

- The published generation is the only availability authority: the D1 pin `published_epg_authority` and `published_epg_show` (primary key run, `film_id`, `channel_id`, `start_ms`; index `(programme_run_id, start_ms)`; `canonical_film_id`). A pin move and a same-run replace advance the generation (`src/published-epg.js`, and the note in `src/sources.js`); Discovery row inserts and deletes and identity binding change rows **without** advancing it. There is no show id across publications.
- The scan reads 72 hours back and 7 days ahead. Reliable Watchlist title matches are stored up to +168 hours; Films outside the Watchlist only up to publication + 24 hours; the main page shows `[now − 72 h, now + 24 h)` ([EPG horizons](../reference/domain/epg-horizons.md), [ADR 0114](0114-film-availability-lifecycle.md)).
- Channels and categories are D1 entities (`epg_channel`, `epg_channel_category`); the effective category is owner, else provider.
- `src/availability-reader.js` owns the canonical read contract (resolver verdict, redirect to survivor, stale and incomplete coverage, never a claim of absence). It reads by Film or the whole window (`availabilityWindowRange`: 72 h back, 24 h ahead); it has no page of shows. `readAvailabilityWindow` validates the whole window set-wise in one D1 batch.
- Finds, the programme and Film Detail still read by storage key. No bounded batch read composes card data for a list of `film.id`.
- The main navigation holds exactly «Главная», «Фильмы», «Люди», «События», and «Программа» is reserved for this card ([ADR 0271, amendment of 23 December 2026](0271-person-catalog-public-read-contract-and-person-pages.md#amendment-2026-12-23-main-navigation)).
- `card()` in `public/app.js` renders every show of a Film from global state. There is no per-show card. `ReturnHome` accepts only `/` as a return target. `/api/programme` already means the Watchlist programme.
- Observed 23 December 2026: 19,214 show rows on 576 channels, the archive present in all three 24-hour bands, Watchlist matches stored for days 0 to 6 after publication ([evidence, with limits](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md)).

## Owner choices

Made by the owner on 23 December 2026, as relayed by the coordinating session, and covered by the [recorded decision](https://github.com/vladimino/iptv-watchlist/pull/2020#issuecomment-7999086003).

1. **Between an EPG publication and the Discovery replay** (observed once: about 30 minutes) the section follows the ADR 0267 rule, the same as the main page (decision 2).
2. **«Программа» looks 7 days ahead at what is already stored:** Watchlist title matches up to +168 hours, other Films only up to publication + 24 hours. No new processing and no extension of non-Watchlist matching. The main page is unchanged (decision 4).

## Decision

### 1. Surface and boundary

- Page `/guide` (nav label «Программа»), served by the same single-page document. `/guide?channel=<channel_id>` is the permanent link of a filter; no channel parameter means all channels. It is not a channel page.
- Two read-only routes, GET and HEAD, under the existing Access boundary. The name `guide` avoids the existing `/api/programme`.
  - `GET /api/guide/index[?channel=<channel_id>]` → the **window index**: every accepted show of the window, without card facts. `{asOf, epoch, state, reasons, window:{fromMs, toMs}, categories:[{key, name, position}], channels:[{channelId, name, category, shows:[[start, end, film, flags]]}], films:[[filmId, runtime]], selected}`. The parameter does not filter the index; it only makes the answer name that channel from the channel snapshot, `selected:{channelId, name, known}`, so a permalink to a channel with no show has a name. `start` and `end` are Unix seconds (`start_ms / 1000`, `end` may be `null`), `film` is a position in `films`, `flags` carries `matchReason` and `basis`.
  - `GET /api/guide/cards?film=<filmId>&film=…` (1 to 24 ids) → `{asOf, epoch, films:{<requested id>: card | {state:'unavailable', reason}}}`. A card holds facts of the Film and of the owner's relation to it, and **no show data**.
- The server decides which shows are accepted. The browser orders, filters, counts and pages the index, and computes show phase and labels with the shared `/film-availability.js`, so no state about the present is stored or baked into an answer.
- Page size (24 cards) and the bound of one card request (24 Films) are tuning defaults, not product constraints.
- Malformed `channel` or `film`, or more than 24 ids → `400`. A well-formed channel unknown to the catalog and to the index is `known:false`: an empty feed «Канал не найден» that keeps the selection.

### 2. Identity of a Film and of a show; effective rows

- A **Show** is a published slot resolved to a Film: key `(start_ms, channel_id, survivor film.id)`. Rows that differ only by the legacy storage key and resolve to one survivor at one slot are one Show. Two different survivors at one slot are two Shows; the reader does not guess between them.
- A **Film** is the survivor `film.id` of the resolver. Repeats of a Film are separate cards with their own dates and status. The card links to the canonical film page. No parallel identity and no storage key leaves the server, except where an existing control needs it (the «started» mark).
- A row counts only under ADR 0248 decision 6 (verdict found or redirected, every typed reference among the survivor's claims, the survivor inside the fan-out caps). Refused and unattached rows are not shown and not counted; they make the answer `partial`.
- **Effective rows** are those of the ADR 0267 rule, through the same shared predicate as the main page (no copy): every row of the pinned run, plus, while the pinned run is not marked replayed, the carried `discovery` rows of the newest earlier marked run. This is a deliberate exception to «never mix generations» for that window, and qualifies ADR 0267 decision 1, which limits the rule to three readers.
- The feed is not limited to Watchlist or Finds: every `basis` is included, and a `title_duration` match keeps its «≈» hint.

### 3. Reads

The read contract stays in `src/availability-reader.js`; no second identity or availability rule is written.

- **Window index (the existing whole-window read, extended).** After the shared Film/Person gate, **one D1 batch** of a fixed statement count, that is one snapshot. No statement takes a value from an earlier execution: the pin is read by each statement as a subquery, and the carry run is the ADR 0267 pick written over that subquery, never a bound run id. `FILM_SHOWS_SQL` already does this for the by-film read with carry-over; the pick text `CARRY_PICK_SQL` is private to `src/published-epg.js`, so the statement is composed there or the text is exported, not copied. Statements: (a) the head, `mode`, `cutover`, `generation`, pinned run, carry run, replay mark, reference-less probe; (b) the window rows under the shared effective-row predicate, a carried row only with `basis='discovery'`; (c) the unattached keys of the run; (d) `identitySetSpecs` over the stored Films of **both** runs in the window, without the carry predicate (a superset, harmless because verdicts are used only for returned rows, so the predicate is evaluated once). Above 40,000 rows in any statement the read is `unavailable`, never truncated.
- **Channels.** Names and effective categories come from the existing channel snapshot (at most 4,000 channels, 100 categories), joined by `channel_id`. Only channels with at least one accepted show are listed. A channel without a category goes to «Без категории», listed last. If the channel catalog cannot be read, the channels are listed in one group by the name on the show row, with reason `channel_catalog_unavailable`.
- **Film cards (new bounded composition).** For at most 24 requested Films, set-wise reads by `film.id` through the existing owners: redirect to the survivor, canonical display title and original, year, runtime, genres, synopsis, poster, credits, external links, the prediction mark and presentation chips, personal rating and watched, Watchlist membership, started mark. Each optional section carries its own state (`present`, `absent`, `unavailable`); a failed section never fails the request. Statement count does not grow with the number of ids. The answer also carries the current `epoch`, one statement.

### 4. Horizon and the read protocol

**Horizon.** Window of an index, at its own `asOf`: `start_ms ≥ asOf − 72 h` (as `availabilityWindowRange`) and `start_ms < asOf + 168 h` (`EPG_RETAIN_FUTURE_MS`), over stored rows.

- What it qualifies: the card's «existing rolling +24 h horizon»; ADR 0114 decision 5 and the EPG horizons rule that 168-hour retention is storage and never a product horizon; and ADR 0248's product window `[now − 72 h, now + 24 h)` for this section. All for «Программа» only.
- What it does not change: storage and matching horizons; the main page, Finds, Film Detail, the catalog API, Person pages; the 72-hour catch-up; the film availability states, where `soon` stays a show inside 24 hours. The section shows each show's phase, not the film state.
- Asymmetry, stated in the UI: beyond publication + 24 hours only Watchlist matches are stored. The feed carries the note «Дальше суток в программе только фильмы из Watchlist: другие фильмы пока известны лишь на сутки после обновления программы», shown at the top of the future part and at the feed's end. An absent Film far ahead is never worded as «не показывают». Counters include what is stored, so a channel's future count is not comparable to its archive count. The stored depth also shrinks as a publication ages (+168 h counts from publication).
- Parameterisation: `availabilityWindowRange(asOf, {futureMs = AVAILABILITY_SOON_MS} = {})`, passed through `readAvailabilityWindow`'s options; only this section passes 168 hours. `AVAILABILITY_SOON_MS`, `filmAvailability`'s `soonMs` and every existing caller keep their defaults, proven by a test. The browser's `effectiveWindow` / `viewingWindow` are not changed and not used.

**Read protocol.** There are no server cursors, anchors or pages of shows.

- **Order:** `(start, channelId, filmId)` over the index, total and stable for equal starts.
- **Client state:** one index (replaced only as a whole), a card cache by `filmId`, and the **view**: a contiguous range of the ordered, channel-filtered index, named by the Show keys of its ends, never by array positions.
- **One index request at a time.** An answer replaces the index atomically, so shows of two publications are never listed together. Cards hold no show data, so a card read at another moment cannot put a show under the wrong publication.
- **Keeping the view across a replacement:** the anchor is the Show key of the first **visible** card. The new view keeps as many shows before the anchor and from it onwards as the old one had (clipped at the ends of the index, at least one page in total), and the anchor card keeps its screen position. If the anchor show is gone, the next show in order takes its place. Shows inserted before the anchor therefore never push it out; shows that fall off an end are reached again by the buttons.
- **Epoch:** `(pinned run, generation, carry run or none, replay mark set or not)`. It is a freshness hint, not a correctness condition.

| Event | Client action |
| --- | --- |
| Open `/guide` or change the channel | read the index (or reuse the one in memory); view = up to 16 shows that started at or before now and up to 8 after it; scroll to «Сейчас»; read the cards of the view |
| «Показать позже», more shows in the index | extend the view by 24; read the missing cards |
| «Показать позже» at the end of the index | read the index again first, then extend; shows that entered +168 h meanwhile appear. The button stays, so the end is never final |
| «Показать раньше» | extend the view back by 24; at the start of the index show «Дальше в прошлое записей нет: архив хранится 72 часа» |
| A card answer carries another `epoch` | read the index again and keep the view; the card cache stays |
| Return to a hidden tab, «Обновить» | read the index again, drop the card cache, keep the view |
| The clock passes `start + 72 h` | remove the show and recount, without a request; a loaded index is filtered the same way |
| An index read fails | keep the loaded index and view, labelled as possibly outdated; extend only within it |
| A requested Film is `unavailable` in the card answer | the card shows «Данные о фильме сейчас недоступны» with the show's channel and time |

The protocol was run as a throwaway model on the real migration chain ([evidence](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md#window-index-model-real-migration-chain)): a pin move between index and cards, a replay mark with and without a marked predecessor, rows inserted behind, a tie group larger than a page, one slot with two storage keys and two Films, the end of the window followed by clock movement, and the 72-hour edge. In each, a full walk of the view after the last index read equals the index, without duplicates.

**Staleness, stated.** The view is as new as its index. Rows that Discovery or binding change inside one generation appear at the next index read. A new publication or the replay mark is noticed when a card answer is read, on return to the tab or on «Обновить»; paging inside already cached cards notices nothing by itself. With no marked predecessor there is no carry-over, so nothing but the replay mark tells the client that the rows added during the replay are there: until one of those events the reader of the page does not see them, including those behind the position. There is no polling.

**Time.**

- A show's **effective end** (EPG end, else start plus runtime, else unknown) decides only its label.
- Labels per card, from `showPhase`: archive «Запись до …» with the 72-hour deadline counted from the start; on air «Идёт, запись должна появиться ≈ …» (no progress bar); future «Запись должна появиться ≈ …»; unknown «Окончание неизвестно». An estimate from the runtime is marked «≈». Nothing is presented as a verified provider recording. A repeat or another channel never changes a card's deadline.
- At the exact 72-hour millisecond `showPhase` already says `expired`, and the client drops that show.
- Days are separators only, by Europe/Madrid calendar date of the start; they have no effect on paging. A 23- or 25-hour day needs no special case.

### 5. UI behaviour

The mockup is [assets/0284-programme-mockup.html](assets/0284-programme-mockup.html) (open locally; it uses `public/styles.css`).

- **Card.** The existing Film Card composition (poster, predicted and actual rating, personal and started flags, title link, facts, mood chips, synopsis, credits) with the screenings block replaced by exactly one show: channel, date, time, status. The shared markup is extracted from `card()`; no second card design. The channel name on it selects that channel. The main page's sidebar filters do not apply here.
- **Sidebar.** Search filters channel names on the client. Categories collapse; the state is kept in browser storage; by default only the selected channel's category is open, and with «Все каналы» only the first; a search opens the matching ones. A channel's number is its shows in the whole index, archive **and** future, counted from the same list the feed shows; a category header's number is the number of channels listed in it; «Все каналы» shows the total of shows. «Без категории» is last. «Все каналы» clears the filter. A selected channel with no show stays visible as selected with 0, named by `selected` of the index answer (without the channel catalog, by its id). A category with no listed channel is not drawn.
- **Paging controls.** «Показать раньше» on top, «Показать позже» at the bottom; on demand, not infinite scroll. Prepending keeps the first visible card at the same screen position (measure before, correct after; posters have fixed dimensions). The view is trimmed at the far end above 240 cards and extended again on demand (a tuning default).
- **Refresh.** As in the protocol of decision 4: return to a hidden tab and «Обновить». No polling.
- **Film Detail and back.** A film opened from the section carries `return=/guide…`; `ReturnHome` accepts the closed set of paths `/` and `/guide` (never another path or origin) and labels the link «К программе». Back restores the index, view and scroll from memory; after a reload it reads the index again and places the view at the Show key kept in history state.
- **Channel on Film Detail.** A show's channel name links to `/guide?channel=<channel_id>` by id, never by name, within the existing history handling. A show without a `channelId` (saved mirror copy) stays plain text.
- **Navigation.** «Программа» becomes the fifth entry of the main navigation, after «События», with the same rules as the others (carries `return`, marked `aria-current`). It must still fit one row at 390 px. **It does not fit with the current `public/styles.css`** (measured on the mockup: document `scrollWidth` 442 at 390 px), so the implementation must change the mobile navigation rule; the mockup marks its proposed change (6 px horizontal padding). This qualifies the «exactly four entries» of the ADR 0271 amendment of 23 December 2026.
- **Mobile (at most 760 px).** The sidebar is a «Каналы: <selected>» button that opens the same list as a panel, with its counters; the feed is one column.
- **Missing data.** No poster: the existing placeholder. No prediction or rating: no badge. An unread section: named («Оценки сейчас недоступны»), never drawn as none.

### 6. Failures and coverage

| State | Condition | UI |
| --- | --- | --- |
| loading | request in flight | skeleton channel list and cards |
| complete and empty | read complete, no accepted show | «В этом окне нет известных показов фильмов на этом канале», with the horizon note |
| partial | `replay_not_complete`, `reference_less_run`, `unbound_rows`, `stale_binding`, `identity_fanout`, `channel_catalog_unavailable` | notice «Показаны не все фильмы»; an empty feed says «Показы неизвестны: расписание неполное», never «нет показов» |
| updating | pinned run not marked replayed (`replay_not_complete`) | notice «Программа обновляется», carried rows shown; also `partial`, so an empty feed says «Показы неизвестны: расписание неполное», never «нет показов» |
| unavailable | marker not `d1`/`open`, no published generation, Film/Person gate closed, schema absent, read error, row cap | `503` with the typed reason; «Программу сейчас прочитать не удалось» and «Повторить». A loaded index stays, labelled as possibly outdated |
| card unavailable | a requested Film is refused or its read failed | the card says so; the show stays in the feed |

No R2 mirror, programme document or other legacy bridge is a fallback. No route writes or repairs.

### 7. Visible choices made here

Accepted with the design; the owner may change them: the browser receives the whole window index of shows (about 120 KB compressed on 19,214 synthetic shows) and the feed waits for it, while cards are read 24 at a time; counters cover the whole window including the future; a category header counts channels; the default open category is the selected channel's, else the first; «Без категории» is last; the first view is 16 before now and 8 after; a page is 24 cards; the view is trimmed above 240; older and later cards load by buttons, not by scrolling; a changed publication is noticed only when a card is read, on return to the tab or on «Обновить», so what the replay added can stay unseen until then.

### 8. Not decided here

Favourites; any storage or matching horizon, retention or archive-window change; a new index or migration (see access patterns); the Finds, programme or Film Detail read cutovers; production activation of anything.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Future bound of 24 hours, as the main page | Hides Watchlist shows that are already stored. Not chosen by the owner. |
| 7 days for all Films | Needs new Discovery, identity and storage work beyond 24 hours. Not chosen by the owner; no follow-up is planned. |
| Pinned run only while it replays | Non-Watchlist films would vanish for the replay, unlike the main page. Not chosen by the owner. |
| Server-side keyset pages of shows with cursors, plus a separate channel list | Drafted first. Rows move inside a generation and between a page statement and its identity check, so it needed two-execution checks, slot-safe cursors, anchored resync reads and end-of-window cursors; and the counters already required the whole-window identity read. One index is simpler and no more expensive to open. |
| Whole-window identity read for every page | Simple and exact, but about 267,000 rows read per page. |
| Feed from the completed programme document or `/api/programme` | Keeps a permanent legacy bridge and storage-key identity, decodes a whole document, and cannot page. |
| Show data inside the card answer | Cards read at different moments would mix publications. |
| Per-Film by-film reads for the cards' shows | Several statements and guards per group; the index already holds the shows. |
| Counters by a SQL `GROUP BY` without identity validation | Cheaper, but counters could disagree with the feed for refused rows. |
| New table, per-channel counters or a materialized index | Needs a writer, lifecycle and consistency rule; the facts are computable from indexed rows. |
| New index `(programme_run_id, channel_id, start_ms)` | No read filters by channel on the server. |
| A separate channel page | Excluded by the approved UX. |

## Access patterns

| Read | Bound | Cost evidence |
| --- | --- | --- |
| Window index, carry-over | both runs' window rows by `(programme_run_id, start_ms)`, identity over the superset of ids, one batch, 40,000-row cap | 360 ms median with JavaScript verdicts for 19,214 shows and 6,500 Films; 863 KB of JSON, 123 KB gzip |
| Window index, pinned run only | the same without a carry run | 261 ms median, same payload |
| Window read today (ends at +24 h) | existing | 266,881 rows read, 573 ms median, 710 ms p95 locally |
| Card composition | at most 24 Films, set-wise by primary or indexed key | not measured |

All figures are local SQLite on synthetic data on the real migration chain ([evidence](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md)); none is a D1 measurement. Nothing scans the catalog or older generations. The card's «bounded paged reads» is met by the cards, which are the expensive part per Film; the list of shows is one bounded window read per open or refresh, not per page. The 168-hour bound adds the stored Watchlist rows beyond +24 hours; their number was not measured. The implementation measures `rows_read`, latency and payload on a production-size synthetic database and, after delivery, in production by authorized read. Workers Paid is the cost baseline; no Free quota is applied.

## Consequences

- The existing window read returns accepted shows, plus one card composition and one UI section. No table, column, index, writer, queue, flag or schedule.
- The product now has two display horizons: 24 hours on the main page and 7 days (partial) here. A Watchlist Film can have a future card here while the main page does not call it «Скоро».
- The canonical availability contract gets a second consumer family before Finds and Film Detail move to it, so for some time «Программа» can differ from them on refused or unattached rows.
- Opening the section waits for the index, and its payload grows with the number of stored shows; production latency is unknown.
- The view can lag the stored rows until the next index read, in particular after a replay with no marked predecessor.
- ADR 0267 gets a fourth reader, and a removed broadcast can appear for the length of a replay, as on the main page.
- The five-item navigation needs a layout check at 390 px.

## Recovery and migration boundary

Code only. Rollout in the order of the implementation cards; readers and API are inert until the UI links to them, so no flag is needed. Rollback is a revert: the navigation entry, page and routes disappear, and there is no data to undo. An existing `/guide` link then gets the Worker's ordinary not-found answer. This ADR authorizes no migration, apply, flag, Task, Access change, forced EPG or Discovery run, or data write.

## Test matrix

| Case | Expected |
| --- | --- |
| Repeats of one Film, same and other channel | one card per show, own status and deadline; another repeat changes neither |
| Two storage keys, one survivor, one slot; two survivors at one slot | one card; two cards |
| 8 or more shows inserted before the visible card, then an index replacement; the visible show removed | the visible card stays with the same count before and after it; the next show takes its place |
| Permalink to a channel with 0 shows; unknown channel; empty feed while updating | named, 0; «Канал не найден»; «Показы неизвестны» |
| Tie group of equal `start_ms` larger than a page | stable order, full walk both directions without duplicate or gap |
| Refused and unattached rows | not listed, `partial`; counters equal the full walk per channel |
| Pin move or replay mark between index and card reads | card answer shows another epoch; the index is replaced as a whole; the view keeps its place |
| Replay mark with no marked predecessor; rows inserted behind | unseen until the next index read, then listed |
| Show enters +168 h while the view is at the end | «позже» reads the index again and shows it |
| Show passes 72 h | leaves and counters fall without a request |
| 72 h and 168 h boundaries to the millisecond | as `showPhase` and the window bounds |
| Watchlist show at +3 days; non-Watchlist rows end at publication + 24 h | the first shown with the horizon note; nothing invented |
| Window parameter | every existing caller of `availabilityWindowRange` and the main page unchanged; film states unchanged by rows beyond 24 h |
| Index under carry-over | rows equal the Finds rule row for row; a carried non-`discovery` or occupied slot is absent; the pair is taken inside the batch |
| Publication before replay | carried rows under the shared predicate, agreeing with Finds; off once marked |
| DST nights, midnight, month and year boundary | separators by Madrid date; windows unaffected |
| Show without end and runtime; on air; runtime-estimated end | the four labels; no progress bar |
| Marker held or not `d1`; no generation; cap exceeded; a card section failing; a refused Film | typed `503`; per-section or per-card `unavailable`; never an empty list as proof |
| Partial and empty | «неизвестны», not «нет» |
| Malformed channel or film id; more than 24 ids | `400` |
| Redirected and retired Film | survivor card or refusal, per resolver |
| GET and HEAD | no write (`tests/get-write-audit.mjs`) |
| Query plans on the real migration chain | index seeks; no catalog or all-run scan |
| `ReturnHome` | `/guide` accepted; other paths and origins rejected |
| Visual, 1280 and 390 px | two panes and one column, channel panel, prepend keeps position, navigation in one row, no horizontal overflow |

## Implementation breakdown (cards to open after acceptance; none opened)

1. **Reader:** the window parameter, effective rows and accepted shows of the window read, epoch, tests and plans. Inert.
2. **Card composition by `film.id`:** bounded batch with per-section states. Inert.
3. **API:** the two routes, typed errors, GET audit, API reference.
4. **UI section:** `/guide`, sidebar, feed, per-show card extracted from `card()`, horizon note, mobile, navigation, `ReturnHome`, EPG horizons reference, Visual QA. Depends on 1 to 3.
5. **Film Detail channel link.** Depends on 4.
6. **Acceptance:** natural-use check and production cost measurement by authorized read, across one publication.

## Evidence

- **Original decision:** [Product Owner decision, 23 December 2026](https://github.com/vladimino/iptv-watchlist/pull/2020#issuecomment-7999086003): Accepted. UX scope: [AIR-1009](https://trello.com/c/XVycwjvf).
- **Implementation:** none.
- **Dated verification:** [23 December 2026 observations and offline plans](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md).
- **Uncertainty:** production latency, `rows_read` and payload of the index; the cost of card composition; how often the window read is `complete`; the replay duration; how many rows lie beyond +24 hours; whether the channel tables are fully populated in production; how often rows move inside a generation; D1 behaviour of the subquery-bound batch and its result size.

## Follow-ups

Favourite channels (AIR-1010); moving Finds and Film Detail to the canonical reader (ADR 0248's own cards).

## Amendment 1 (Accepted, AIR-1102): the show's fourth element only for a `title_duration` match

**Status:** Accepted 2026-12-24 by the Product Owner. **Approval source:** [Controller record on the PR](https://github.com/vladimino/iptv-watchlist/pull/2184#issuecomment-8042048330). **Card:** AIR-1102.

**Problem.** Decision 1 gives every show of the window index a fourth element `flags` = `{basis, matchReason}`. The page reads it only to draw the «≈» hint of a `title_duration` match and its reason; on the measured index 294 of 18,880 shows need it, and the rest is most of the payload.

**Decision (amends the `shows` shape of decision 1).**

1. A show is `[start, end, film]`; it has the fourth element `{basis, matchReason}` only when `basis` is `title_duration`.
2. Absent flags mean "not a `title_duration` match". The index no longer states any other basis.
3. Nothing visible changes. A page loaded before the change reads a missing element as no basis, and the new page reads the previous full shape the same way.

Decision 2 (every `basis` is included, a `title_duration` match keeps its «≈» hint) is unchanged.
