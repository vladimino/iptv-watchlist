# ADR 0284: A «Программа» section to choose films by TV channel, read by bounded pages from the published show rows

**Status:** Proposed  
**Original decision date:** `unknown (not decided)`  
**Recorded at:** 2026-12-23  
**Approval source:** not documented. The UX scope was approved by the owner on 22 December 2026 on [AIR-1009](https://trello.com/c/XVycwjvf); two further choices were made by the owner on 23 December 2026 (see «Owner choices»). The decision on this ADR itself is pending.  
**Related work:** [AIR-1009](https://trello.com/c/XVycwjvf); favourite channels are out of scope (separate card AIR-1010); [ADR 0114](0114-film-availability-lifecycle.md), [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md)  
**Supersedes:** None. On acceptance it qualifies, for this section only: ADR 0114 decision 5 and the [EPG horizons](../reference/domain/epg-horizons.md) contract (decision 4 below), ADR 0248 (decision 3), ADR 0267 decision 1 (decision 2) and the four-entry navigation of the ADR 0271 amendment (decision 5).  
**Superseded by:** None

## Context

The owner wants to choose catalog films by TV channel. It is a film picker over the catch-up archive, not linear TV. Approved UX: a section «Программа» with two panes; a sidebar of current channels grouped by collapsible categories with channel search and showing counters; a main feed of full Film Cards, one card per show, in one chronological order, opened around now with the archive visible, extended on demand in both directions; channel selection is a filter with a permanent URL.

Facts on `main` at `7ab8279`:

- The published generation is the only availability authority: the D1 pin `published_epg_authority` and `published_epg_show` (primary key run, `film_id`, `channel_id`, `start_ms`; index `(programme_run_id, start_ms)`; `canonical_film_id`). Rows also change **inside** a generation (same-run replace, Discovery inserts and deletes, binding), and there is no show id across publications.
- The scan reads 72 hours back and 7 days ahead. Reliable Watchlist title matches are stored up to +168 hours; Films outside the Watchlist only up to publication + 24 hours; the main page shows `[now − 72 h, now + 24 h)` ([EPG horizons](../reference/domain/epg-horizons.md), [ADR 0114](0114-film-availability-lifecycle.md)).
- Channels and categories are D1 entities (`epg_channel`, `epg_channel_category`); the effective category is owner, else provider.
- `src/availability-reader.js` owns the canonical read contract (resolver verdict, redirect to survivor, stale and incomplete coverage, never a claim of absence). It reads by Film or the whole window (`availabilityWindowRange`: 72 h back, 24 h ahead); it has no page of shows. `readAvailabilityWindow` validates the whole window set-wise in one D1 batch.
- Finds, the programme and Film Detail still read by storage key. No bounded batch read composes card data for a list of `film.id`.
- The main navigation holds exactly «Главная», «Фильмы», «Люди», «События», and «Программа» is reserved for this card ([ADR 0271, amendment of 23 December 2026](0271-person-catalog-public-read-contract-and-person-pages.md#amendment-2026-12-23-main-navigation)).
- `card()` in `public/app.js` renders every show of a Film from global state. There is no per-show card. `ReturnHome` accepts only `/` as a return target. `/api/programme` already means the Watchlist programme.
- Observed 23 December 2026: 19,214 show rows on 576 channels, the archive present in all three 24-hour bands, Watchlist matches stored for days 0 to 6 after publication ([evidence, with limits](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md)).

## Owner choices

Made by the owner on 23 December 2026, as relayed by the coordinating session; the formal record comes with the decision on this ADR.

1. **Between an EPG publication and the Discovery replay** (observed once: about 30 minutes) the section follows the ADR 0267 rule, the same as the main page (decision 2).
2. **«Программа» looks 7 days ahead at what is already stored:** Watchlist title matches up to +168 hours, other Films only up to publication + 24 hours. No new processing and no extension of non-Watchlist matching. The main page is unchanged (decision 4).

## Decision

### 1. Surface and boundary

- Page `/guide` (nav label «Программа»), served by the same single-page document. `/guide?channel=<channel_id>` is the permanent link of a filter; no channel parameter means all channels. It is not a channel page.
- Two read-only routes, GET and HEAD, under the existing Access boundary. The name `guide` avoids the existing `/api/programme`.
  - `GET /api/guide/channels` → `{asOf, state, reasons, epoch, categories:[{key, name, position, channels:[{channelId, name, starts:[minutes relative to asOf]}]}]}`.
  - `GET /api/guide/shows?channel=&cursor=&direction=earlier|later` or `?channel=&anchor=&before=&after=` → `{asOf, epoch, state, reasons, window:{fromMs, toMs}, shows:[{key, channelId, channel, start, end, matchReason, basis, filmId}], films:{<filmId>: card}, earlier, later}`; `earlier` and `later` are cursors or `null`.
- The server decides acceptance, order and paging. The browser computes show phase and labels with the shared `/film-availability.js`, so no state about the present is stored or baked into an answer.
- A cursor page is 24 rows. An anchored read takes `before` and `after`, `before + after ≤ 96` (the bound of card composition per request). Both values are tuning defaults, not product constraints.
- Malformed `channel`, `cursor`, `anchor`, `direction`, `before` or `after` → `400`. A well-formed unknown channel → `200`, empty, `channel.known:false`.

### 2. Identity of a Film and of a show; effective rows

- A **Show** is a published slot resolved to a Film: key `(start_ms, channel_id, survivor film.id)`. Rows that differ only by the legacy storage key and resolve to one survivor at one slot are one Show. Two different survivors at one slot are two Shows; the reader does not guess between them.
- A **Film** is the survivor `film.id` of the resolver. Repeats of a Film are separate cards with their own dates and status. The card links to the canonical film page. No parallel identity and no storage key leaves the server, except where an existing control needs it (the «started» mark).
- A row counts only under ADR 0248 decision 6 (verdict found or redirected, every typed reference among the survivor's claims, the survivor inside the fan-out caps). Refused and unattached rows are not shown and not counted; they make the answer `partial`.
- **Effective rows** are those of the ADR 0267 rule, through the same shared predicate as the main page (no copy): every row of the pinned run, plus, while the pinned run is not marked replayed, the carried `discovery` rows of the newest earlier marked run. This is a deliberate exception to «never mix generations» for that window, and qualifies ADR 0267 decision 1, which limits the rule to three readers.
- The feed is not limited to Watchlist or Finds: every `basis` is included, and a `title_duration` match keeps its «≈» hint.

### 3. Reads

The read contract stays in `src/availability-reader.js`; no second identity or availability rule is written.

- **Page of shows (new entry point).** The page statement reads one branch per run, never `programme_run_id IN (…)`: `p` = the pinned run, `ORDER BY (start_ms, channel_id, film_id) LIMIT n`, materialized; the carry branch = the carry run filtered by the shared ADR 0267 predicate, its own `ORDER BY … LIMIT n`, and, when `p` is full, bounded by `p`'s last `start_ms` (nothing beyond it can enter the page); the two are merged by the same order and `LIMIT`. Without a carry run only `p` exists.
- **Identity of a page, without repeating the page query.** The identity capture embeds its stored-Film `SELECT` in four statements, so the page query must not be that `SELECT`. The reader first runs the page statement and takes its distinct stored ids; then one D1 batch runs the marker, the replay mark, the page statement again and `identitySetSpecs` / `identityOfSet` (`evaluate` with the pair veto) over those ids bound as one JSON list. The second batch is the snapshot: its rows are the answer, so no guard or closing fence is needed. The page statement runs twice, not five times. If the batch's rows name a stored Film that was not bound (rows moved between the two reads), the reader repeats once with the new ids and then answers `503 page_moved`. **This extends the set-wise capture that the ADR 0248 amendment of 22 December 2026 allows to the window driver only; accepting this ADR approves that extension.**
- **Channel list.** The existing whole-window read, changed to also return its accepted rows (channel, start, survivor), to apply the effective-row rule and the section's future bound. Under carry-over the rows come from one branch per run; the identity capture takes the stored ids of **both runs in the window without the carry predicate** (a superset, harmless because verdicts are used only for returned rows), so the predicate is evaluated once. Counts are computed by the same acceptance function as the feed, and count showings. The read is one batch of fixed statement count; above its 40,000-row cap it is `unavailable`, never truncated. It runs when the section opens, on refresh and after an epoch change, not per page, and the feed does not wait for it.
- **Channels.** Names and effective categories come from the existing channel snapshot (at most 4,000 channels, 100 categories). Only channels with at least one accepted show in the window are listed. A channel without a category goes to «Без категории», listed last. If the channel catalog cannot be read, the channels are listed in one group by the name on the show row, with reason `channel_catalog_unavailable`.
- **Film cards (new bounded composition).** For the at most 96 distinct survivors of a page, set-wise reads by `film.id` through the existing owners: canonical display title and original, year, runtime, genres, synopsis, poster, credits, external links, the prediction mark and presentation chips, personal rating and watched, Watchlist membership, started mark. Each optional section carries its own state (`present`, `absent`, `unavailable`); a failed section never fails the page. Statement count does not grow with the page size.

### 4. Horizon, order, paging, time

**Horizon.** Window of a request, at its own `now`: `start_ms ≥ now − 72 h` (as `availabilityWindowRange`) and `start_ms < now + 168 h` (`EPG_RETAIN_FUTURE_MS`), over stored rows. At the exact 72-hour millisecond `showPhase` already says `expired`, and the client drops that card.

- What it qualifies: the card's «existing rolling +24 h horizon»; ADR 0114 decision 5 and the EPG horizons rule that 168-hour retention is storage and never a product horizon; and ADR 0248's product window `[now − 72 h, now + 24 h)` for the section's channel list and feed. All for «Программа» only.
- What it does not change: storage and matching horizons; the main page, Finds, Film Detail, the catalog API, Person pages; the 72-hour catch-up; the film availability states, where `soon` stays a show inside 24 hours. The section shows each show's phase, not the film state.
- Asymmetry, stated in the UI: beyond publication + 24 hours only Watchlist matches are stored. The feed carries the note «Дальше суток в программе только фильмы из Watchlist: другие фильмы пока известны лишь на сутки после обновления программы», shown at the top of the future part and at the feed's end. An absent Film far ahead is never worded as «не показывают». Counters include what is stored, so a channel's future count is not comparable to its archive count. The stored depth also shrinks as a publication ages (+168 h counts from publication).
- Parameterisation: `availabilityWindowRange(asOf, {futureMs = AVAILABILITY_SOON_MS} = {})`, passed through `readAvailabilityWindow`'s options; only this section passes 168 hours. `AVAILABILITY_SOON_MS`, `filmAvailability`'s `soonMs` and every existing caller keep their defaults, proven by a test. The browser's `effectiveWindow` / `viewingWindow` are not changed and not used: the section takes its window from the server answer.

**Order and paging.**

- Order: `(start_ms, channel_id, film_id)`, the stored key, which is total and stable for equal starts.
- Keyset paging on that key. A page never splits a slot `(start_ms, channel_id)`, so a slot's rows cannot repeat across a boundary: the reader asks for a few spare rows and drops the last slot when the limit cut it. The cursor moves past the last **raw** row read, so refused rows shorten a page and never leave a gap. The client also drops a key it already holds.
- The seek starts at the cursor's `start_ms`, not at the window edge.
- The cursor binds the position, not the instant: the upper bound moves forward with the clock and «Показать позже» picks up what entered; the lower bound moves and the feed ends at the archive edge with «Дальше в прошлое записей нет: архив хранится 72 часа». The upper end says how far the schedule is known, never that nothing is broadcast.

**Time.**

- A show's **effective end** (EPG end, else start plus runtime, else unknown) decides only its label.
- First load: an anchored read at `now`: up to 16 shows that started at or before it and up to 8 after it, because the archive is primary. It scrolls to the boundary, marked «Сейчас».
- Labels per card, from `showPhase`: archive «Запись до …» with the 72-hour deadline counted from the start; on air «Идёт, запись должна появиться ≈ …» (no progress bar); future «Запись должна появиться ≈ …»; unknown «Окончание неизвестно». An estimate from the runtime is marked «≈». Nothing is presented as a verified provider recording. A repeat or another channel never changes a card's deadline.
- Expiry is by the clock: the client removes a card when its phase becomes `expired` and recounts the channel counters from `starts`, without a request and without any EPG sync.
- Days are separators only, by Europe/Madrid calendar date of the start; they have no effect on paging. A 23- or 25-hour day needs no special case.
- **Change detection and termination.** The **epoch** of an answer is `(pinned run, generation, carry run or none)`, read in the same batch as the rows; the cursor carries it. A continuation answers `409 stale_cursor` only when the epoch differs: a new publication, or the carry-over switching off at the replay mark. Rows inserted, deleted or bound **inside** an epoch never refuse a page: keyset paging continues from the position, so rows ahead of it are picked up and nothing already passed is repeated.
  - On `409` the client makes one anchored read that **includes the requested page**: `anchor` = the loaded edge card on the requested side, the loaded cards up to 72 on the near side and 24 beyond the edge (`before=min(loaded,72), after=24` for «позже», mirrored for «раньше»). It replaces everything loaded, so two epochs are never shown together. Cards beyond that leave the page and are reached again by the buttons, with the returned cursors; the card at the edge keeps its screen position.
  - **Termination.** An anchored read has no cursor, so it cannot answer `409`; one user action is at most one refused request and one anchored read. Within an epoch every accepted continuation moves the cursor strictly forward (or back) over a finite window, so paging ends even while rows are being inserted. An epoch changes at most twice per publication.
  - **What an epoch does not see.** A row inserted or deleted behind the position, or an identity re-pointed, stays unseen until the next anchored read (the carry-over switching off, return to the tab, «Обновить»). During the replay the section says «Программа обновляется», and the epoch change at its end repairs the loaded range. There is no row-level revision token: a digest of counts, `rowid` and starts cannot see every delete and re-insert, and computing one would read the whole run on every page.

### 5. UI behaviour

The mockup is [assets/0284-programme-mockup.html](assets/0284-programme-mockup.html) (open locally; it uses `public/styles.css`).

- **Card.** The existing Film Card composition (poster, predicted and actual rating, personal and started flags, title link, facts, mood chips, synopsis, credits) with the screenings block replaced by exactly one show: channel, date, time, status. The shared markup is extracted from `card()`; no second card design. The channel name on it selects that channel. The main page's sidebar filters do not apply here.
- **Sidebar.** Search filters channel names on the client. Categories collapse; the state is kept in browser storage; by default only the selected channel's category is open, and with «Все каналы» only the first; a search opens the matching ones. A channel's number is its shows in the whole window, archive **and** future; a category header's number is the number of channels listed in it; «Все каналы» shows the total of shows. «Без категории» is last. «Все каналы» clears the filter. A selected channel with no show stays visible as selected with 0. A category with no listed channel is not drawn.
- **Paging controls.** «Показать раньше» on top, «Показать позже» at the bottom; on demand, not infinite scroll. Prepending keeps the first visible card at the same screen position (measure before, correct after; posters have fixed dimensions). The client trims the far end above 240 cards and loads it again on demand (a tuning default). After a resync it holds at most 96 (decision 4).
- **Refresh.** On return to a hidden tab and on «Обновить», read the channel list and make an anchored read at the first visible card, `before=48, after=48`. No polling.
- **Film Detail and back.** A film opened from the section carries `return=/guide…`; `ReturnHome` accepts the closed set of paths `/` and `/guide` (never another path or origin) and labels the link «К программе». Back restores the loaded feed and scroll from memory; after a reload it re-reads around the slot kept in history state.
- **Channel on Film Detail.** A show's channel name links to `/guide?channel=<channel_id>` by id, never by name, within the existing history handling. A show without a `channelId` (saved mirror copy) stays plain text.
- **Navigation.** «Программа» becomes the fifth entry of the main navigation, after «События», with the same rules as the others (carries `return`, marked `aria-current`). It must still fit one row at 390 px. **It does not fit with the current `public/styles.css`** (measured on the mockup: document `scrollWidth` 442 at 390 px), so the implementation must change the mobile navigation rule; the mockup marks its proposed change (6 px horizontal padding). This qualifies the «exactly four entries» of the ADR 0271 amendment of 23 December 2026.
- **Mobile (at most 760 px).** The sidebar is a «Каналы: <selected>» button that opens the same list as a panel, with its counters; the feed is one column.
- **Missing data.** No poster: the existing placeholder. No prediction or rating: no badge. An unread section: named («Оценки сейчас недоступны»), never drawn as none.

### 6. Failures and coverage

| State | Condition | UI |
| --- | --- | --- |
| loading | request in flight | skeleton cards; the sidebar and the feed load independently |
| complete and empty | read complete, no accepted show | «В этом окне нет известных показов фильмов на этом канале», with the horizon note |
| partial | `reference_less_run`, `unbound_rows`, `stale_binding`, `identity_fanout`, `channel_catalog_unavailable` | notice «Показаны не все фильмы»; an empty feed says «Показы неизвестны: расписание неполное», never «нет показов» |
| updating | pinned run not marked replayed (`replay_not_complete`) | notice «Программа обновляется», carried rows shown |
| unavailable | marker not `d1`/`open`, no published generation, Film/Person gate closed, schema absent, read error, row cap, `page_moved` | `503` with the typed reason; «Программу сейчас прочитать не удалось» and «Повторить». Cards already loaded stay, labelled as possibly outdated; nothing is appended |
| stale | epoch changed | `409`, silent resync (decision 4) |

No R2 mirror, programme document or other legacy bridge is a fallback. No route writes or repairs.

### 7. Visible choices made here

For the owner to confirm or change: counters cover the whole window including the future; a category header counts channels; the default open category is the selected channel's, else the first; «Без категории» is last; the first load is 16 before now and 8 after; a page is 24 cards; the feed is trimmed above 240; older and later cards load by buttons, not by scrolling; a resync is silent and keeps at most 96 cards.

### 8. Not decided here

Favourites; any storage or matching horizon, retention or archive-window change; a new index or migration (see access patterns); the Finds, programme or Film Detail read cutovers; production activation of anything.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Future bound of 24 hours, as the main page | Hides Watchlist shows that are already stored. Not chosen by the owner. |
| 7 days for all Films | Needs new Discovery, identity and storage work beyond 24 hours. Not chosen by the owner; no follow-up is planned. |
| Pinned run only while it replays | Non-Watchlist films would vanish for the replay, unlike the main page. Not chosen by the owner. |
| Feed from the completed programme document or `/api/programme` | Keeps a permanent legacy bridge and storage-key identity, decodes a whole document, and cannot page. |
| Send the whole window index to the browser and page on the client | No server paging problems, but every open ships many thousands of entries with identities and the feed is no longer read by bounded pages. |
| Whole-window identity read for every page | Simple and exact, but about 267,000 rows read per page. |
| Per-Film by-film reads for a page | Returns each Film's other shows, needs guards and several statements per group; the page needs only its own rows. |
| Counters by a SQL `GROUP BY` without identity validation | Cheaper, but counters could disagree with the feed for refused rows. |
| New table, per-channel counters or a materialized feed | Needs a writer, lifecycle and consistency rule; the facts are computable from indexed rows. |
| Index `(programme_run_id, channel_id, start_ms)` now | Would help a one-channel page, which reads at most the run's window rows (about 5 ms locally on 19,214 rows). The need is not shown; see access patterns. |
| Refuse a continuation on any row change (a revision token over the run's rows) | During the replay rows change continuously, so paging could be refused again and again; the token reads the whole run per page and still misses some delete and re-insert pairs. |
| `programme_run_id IN (pinned, carry)` in one page statement | The index order is lost and both runs are visited and sorted for one page. |
| Cursor bound to `asOf` (ADR 0248 decision 10 for lists) | Freezes the window end; a feed read over hours would miss what entered and keep what expired. |
| Offset or day-based pages | Unstable under inserts; day size varies from a few to thousands of cards. |
| A separate channel page | Excluded by the approved UX. |

## Access patterns

| Read | Bound | Cost evidence |
| --- | --- | --- |
| Page, all channels | one range seek per run on `(programme_run_id, start_ms)` from the cursor, each with `LIMIT`; the carry branch also bounded by the pinned page's edge | carry-over: 0.9 to 1.7 ms (naive `IN` form 8 to 53 ms) |
| Page, one channel | same index filtered by channel; a channel with few shows reads the window rows of each run | carry-over: 2.5 to 13 ms |
| Identity for a page | the page statement once more plus the capture over the bound ids, one batch | 2.4 to 3.3 ms (page query embedded in the capture: 7 to 10 ms) |
| Channel list, pinned run | window rows and their identity set, one batch, 40,000-row cap | 266,881 rows read, 573 ms median, 710 ms p95 for a window ending at +24 h; 180 ms for rows and capture in this card's smaller synthetic world |
| Channel list, carry-over | both runs' rows, capture over the superset of ids | 205 to 251 ms (predicate embedded in the capture: 243 to 368 ms) |
| Card composition | at most 96 Films, set-wise by primary or indexed key | not measured |

All figures are local SQLite on synthetic data on the real migration chain ([evidence](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md)); none is a D1 measurement. Nothing scans the catalog or older generations. The 168-hour bound adds the stored Watchlist rows beyond +24 hours to the channel list read; their number was not measured. The implementation measures `rows_read` and latency on a production-size synthetic database and, after delivery, in production by authorized read. The channel index is added only if a one-channel page is shown to be slow; it would then need an owner-assigned migration number and a separate apply approval. Workers Paid is the cost baseline; no Free quota is applied.

## Consequences

- One new read entry point, one extended one, one card composition and one UI section. No table, column, index, writer, queue, flag or schedule.
- The product now has two display horizons: 24 hours on the main page and 7 days (partial) here. A Watchlist Film can have a future card here while the main page does not call it «Скоро».
- The canonical availability contract gets a second consumer family before Finds and Film Detail move to it, so for some time «Программа» can differ from them on refused or unattached rows.
- Inside an epoch the feed and counters can lag rows that moved until the next anchored read.
- The channel list is the expensive read; it is slower than a page and its latency in production is unknown.
- ADR 0267 gets a fourth reader, and a removed broadcast can appear for the length of a replay, as on the main page.
- The five-item navigation needs a layout check at 390 px.

## Recovery and migration boundary

Code only. Rollout in the order of the implementation cards; readers and API are inert until the UI links to them, so no flag is needed. Rollback is a revert: the navigation entry, page and routes disappear, and there is no data to undo. An existing `/guide` link then gets the Worker's ordinary not-found answer. This ADR authorizes no migration, apply, flag, Task, Access change, forced EPG or Discovery run, or data write.

## Test matrix

| Case | Expected |
| --- | --- |
| Repeats of one Film, same and other channel | one card per show, own status and deadline; another repeat changes neither |
| Two storage keys, one survivor, one slot | one card |
| Equal `start_ms` on many channels across a page boundary | stable order, no split slot, no duplicate or gap in a full walk both directions |
| Refused and unattached rows inside a page | shorter page, `partial`, cursor continues, counts equal the full walk |
| Counters against a full walk per channel | equal |
| Clock moves between pages; show enters +168 h; show passes 72 h | entering show reachable by «позже»; expired card leaves and counters fall without a request |
| 72 h and 168 h boundaries to the millisecond | as `showPhase` and the window bounds |
| Watchlist show at +3 days; non-Watchlist rows end at publication + 24 h | the first shown with the horizon note; nothing invented |
| Window parameter | every existing caller of `availabilityWindowRange` and the main page unchanged; film states unchanged by rows beyond 24 h |
| New publication; carry-over switching off | `409`, one anchored read that contains the requested page, anchor kept, no mixed epochs |
| Rows inserted on every request (replay), inside one epoch | no `409`; a walk reaches the window end with strictly advancing cursors |
| Same-run insert or delete behind the position | unchanged page; corrected by the next anchored read |
| Resync with more than 96 cards loaded | split as decision 4; removed cards reachable again |
| Page statement under carry-over | per-run form equals the single-predicate form row for row; index seeks, no `IN` over runs |
| Publication before replay | carried rows under the shared predicate, agreeing with Finds; off once marked |
| DST nights, midnight, month and year boundary | separators by Madrid date; windows unaffected |
| Show without end and runtime; on air; runtime-estimated end | the four labels; no progress bar |
| Marker held or not `d1`; no generation; cap exceeded; a card section failing | typed `503`; per-section `unavailable`; never an empty list as proof |
| Partial and empty | «неизвестны», not «нет» |
| Unknown or malformed channel, cursor, foreign cursor | typed answer |
| Redirected and retired Film | survivor card or refusal, per resolver |
| GET and HEAD | no write (`tests/get-write-audit.mjs`) |
| Query plans on the real migration chain | index seeks; no catalog or all-run scan |
| `ReturnHome` | `/guide` accepted; other paths and origins rejected |
| Visual, 1280 and 390 px | two panes and one column, channel panel, prepend keeps position, navigation in one row, no horizontal overflow |

## Implementation breakdown (cards to open after acceptance; none opened)

1. **Reader:** page of shows, the window parameter and accepted rows of the window read, effective rows, epoch, tests and plans. Inert.
2. **Card composition by `film.id`:** bounded batch with per-section states. Inert.
3. **API:** the two routes, cursor, typed errors, GET audit, API reference.
4. **UI section:** `/guide`, sidebar, feed, per-show card extracted from `card()`, horizon note, mobile, navigation, `ReturnHome`, EPG horizons reference, Visual QA. Depends on 1 to 3.
5. **Film Detail channel link.** Depends on 4.
6. **Acceptance:** natural-use check and production cost measurement by authorized read, across one publication.

## Evidence

- **Original decision:** not recorded (Proposed). UX scope: [AIR-1009](https://trello.com/c/XVycwjvf).
- **Implementation:** none.
- **Dated verification:** [23 December 2026 observations and offline plans](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md).
- **Uncertainty:** production latency and `rows_read` of every new read; the cost of identity capture and card composition for a page; how often the window read is `complete`; the replay duration; how many rows lie beyond +24 hours; whether the channel tables are fully populated in production; how often rows move inside a generation; D1 behaviour of the materialized branch and the bound id list.

## Follow-ups

Favourite channels (AIR-1010); moving Finds and Film Detail to the canonical reader (ADR 0248's own cards).
