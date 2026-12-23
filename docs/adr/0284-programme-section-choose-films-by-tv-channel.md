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
  - `GET /api/guide/channels` → `{asOf, state, reasons, revision, categories:[{key, name, position, channels:[{channelId, name, starts:[minutes relative to asOf]}]}]}`.
  - `GET /api/guide/shows?channel=&cursor=&direction=earlier|later&anchor=&limit=` → `{asOf, revision, state, reasons, window:{fromMs, toMs}, shows:[{key, channelId, channel, start, end, matchReason, basis, filmId}], films:{<filmId>: card}, earlier, later}`; `earlier` and `later` are cursors or `null`.
- The server decides acceptance, order and paging. The browser computes show phase and labels with the shared `/film-availability.js`, so no state about the present is stored or baked into an answer.
- `limit` defaults to 24 and is capped at 96 (a resync reload). Both values are tuning defaults, not product constraints.
- Malformed `channel`, `cursor`, `anchor`, `direction` or `limit` → `400`. A well-formed unknown channel → `200`, empty, `channel.known:false`.

### 2. Identity of a Film and of a show; effective rows

- A **Show** is a published slot resolved to a Film: key `(start_ms, channel_id, survivor film.id)`. Rows that differ only by the legacy storage key and resolve to one survivor at one slot are one Show. Two different survivors at one slot are two Shows; the reader does not guess between them.
- A **Film** is the survivor `film.id` of the resolver. Repeats of a Film are separate cards with their own dates and status. The card links to the canonical film page. No parallel identity and no storage key leaves the server, except where an existing control needs it (the «started» mark).
- A row counts only under ADR 0248 decision 6 (verdict found or redirected, every typed reference among the survivor's claims, the survivor inside the fan-out caps). Refused and unattached rows are not shown and not counted; they make the answer `partial`.
- **Effective rows** are those of the ADR 0267 rule, through the same shared predicate as the main page (no copy): every row of the pinned run, plus, while the pinned run is not marked replayed, the carried `discovery` rows of the newest earlier marked run. This is a deliberate exception to «never mix generations» for that window, and qualifies ADR 0267 decision 1, which limits the rule to three readers.
- The feed is not limited to Watchlist or Finds: every `basis` is included, and a `title_duration` match keeps its «≈» hint.

### 3. Reads

The read contract stays in `src/availability-reader.js`; no second identity or availability rule is written.

- **Page of shows (new entry point).** One D1 batch: marker, replay mark and carry run, revision, the keyset page of rows, and the identity read-set of exactly the stored Films of that page (`identitySetSpecs` / `identityOfSet`, `evaluate` with the pair veto). The batch is the snapshot, so no guard or closing fence is needed. **This extends the set-wise capture that the ADR 0248 amendment of 22 December 2026 allows to the window driver only; accepting this ADR approves that extension.**
- **Channel list.** The existing whole-window read, changed to also return its accepted rows (channel, start, survivor), to take the effective-row predicate and the section's future bound. Counts are therefore computed by the same acceptance function as the feed, and count showings. The read is one batch of fixed statement count; above its 40,000-row cap it is `unavailable`, never truncated. It runs when the section opens, on refresh and after a revision change, not per page, and the feed does not wait for it.
- **Channels.** Names and effective categories come from the existing channel snapshot (at most 4,000 channels, 100 categories). Only channels with at least one accepted show in the window are listed. A channel without a category goes to «Без категории», listed last. If the channel catalog cannot be read, the channels are listed in one group by the name on the show row, with reason `channel_catalog_unavailable`.
- **Film cards (new bounded composition).** For the at most 96 distinct survivors of a page, set-wise reads by `film.id` through the existing owners: canonical display title and original, year, runtime, genres, synopsis, poster, credits, external links, the prediction mark and presentation chips, personal rating and watched, Watchlist membership, started mark. Each optional section carries its own state (`present`, `absent`, `unavailable`); a failed section never fails the page. Statement count does not grow with the page size.

### 4. Horizon, order, paging, time

**Horizon.** Window of a request, at its own `now`: `start_ms > now − 72 h` and `start_ms < now + 168 h` (`EPG_RETAIN_FUTURE_MS`), over stored rows.

- What it qualifies: the card's «existing rolling +24 h horizon»; ADR 0114 decision 5 and the EPG horizons rule that 168-hour retention is storage and never a product horizon; and ADR 0248's product window `[now − 72 h, now + 24 h)` for the section's channel list and feed. All for «Программа» only.
- What it does not change: storage and matching horizons; the main page, Finds, Film Detail, the catalog API, Person pages; the 72-hour catch-up; the film availability states, where `soon` stays a show inside 24 hours. The section shows each show's phase, not the film state.
- Asymmetry, stated in the UI: beyond publication + 24 hours only Watchlist matches are stored. The feed carries the note «Дальше суток в программе только фильмы из Watchlist: другие фильмы пока известны лишь на сутки после обновления программы», shown at the top of the future part and at the feed's end. An absent Film far ahead is never worded as «не показывают». Counters include what is stored, so a channel's future count is not comparable to its archive count. The stored depth also shrinks as a publication ages (+168 h counts from publication).
- Parameterisation: `availabilityWindowRange(asOf, {futureMs = AVAILABILITY_SOON_MS} = {})`, passed through `readAvailabilityWindow`'s options; only this section passes 168 hours. `AVAILABILITY_SOON_MS`, `filmAvailability`'s `soonMs` and every existing caller keep their defaults, proven by a test. The browser's `effectiveWindow` / `viewingWindow` are not changed and not used: the section takes its window from the server answer.

**Order and paging.**

- Order: `(start_ms, channel_id, film_id)`, the stored key, which is total and stable for equal starts.
- Keyset paging on that key. A page never splits a slot `(start_ms, channel_id)`, so a slot's rows cannot repeat across a boundary. The cursor moves past the last **raw** row read, so refused rows shorten a page and never leave a gap. The client also drops a key it already holds.
- The seek starts at the cursor's `start_ms`, not at the window edge.
- The cursor binds the position, not the instant: the upper bound moves forward with the clock and «Показать позже» picks up what entered; the lower bound moves and the feed ends at the archive edge with «Дальше в прошлое записей нет: архив хранится 72 часа». The upper end says how far the schedule is known, never that nothing is broadcast.

**Time.**

- A show's **effective end** (EPG end, else start plus runtime, else unknown) decides only its label.
- First load: the anchor is `now`: up to 16 shows that started at or before it and up to 8 after it, because the archive is primary. It scrolls to the boundary, marked «Сейчас».
- Labels per card, from `showPhase`: archive «Запись до …» with the 72-hour deadline counted from the start; on air «Идёт, запись должна появиться ≈ …» (no progress bar); future «Запись должна появиться ≈ …»; unknown «Окончание неизвестно». An estimate from the runtime is marked «≈». Nothing is presented as a verified provider recording. A repeat or another channel never changes a card's deadline.
- Expiry is by the clock: the client removes a card when its phase becomes `expired` and recounts the channel counters from `starts`, without a request and without any EPG sync.
- Days are separators only, by Europe/Madrid calendar date of the start; they have no effect on paging. A 23- or 25-hour day needs no special case.
- **Change detection.** `revision` is a digest computed per request from facts, with no writer: run, generation, carry run, replay mark, and over the rows of the effective run or runs: row count, attached count, highest `rowid`, sum of starts. The cursor carries it. A continuation whose revision differs answers `409 stale_cursor`. The client then **replaces** everything it loaded with one anchored read (`anchor` = the first visible slot, `limit` = the number loaded, at most 96) and keeps that card in place; it never appends rows of one revision to rows of another. If the next continuation is stale again, it shows «Программа обновляется» and retries on the next user action, not in a loop. The token does not see a change that only re-points an identity (a merge or correction); such a change shows on the next full read, and the client's key de-duplication prevents a doubled card.

### 5. UI behaviour

The mockup is [assets/0284-programme-mockup.html](assets/0284-programme-mockup.html) (open locally; it uses `public/styles.css`).

- **Card.** The existing Film Card composition (poster, predicted and actual rating, personal and started flags, title link, facts, mood chips, synopsis, credits) with the screenings block replaced by exactly one show: channel, date, time, status. The shared markup is extracted from `card()`; no second card design. The channel name on it selects that channel. The main page's sidebar filters do not apply here.
- **Sidebar.** Search filters channel names on the client. Categories collapse; the state is kept in browser storage; by default only the selected channel's category is open; a search opens the matching ones. «Все каналы» clears the filter. A selected channel with no show stays visible as selected with 0. A category with no listed channel is not drawn.
- **Paging controls.** «Показать раньше» on top, «Показать позже» at the bottom; on demand, not infinite scroll. Prepending keeps the first visible card at the same screen position (measure before, correct after; posters have fixed dimensions). The client may trim the far end of a very long feed and load it again on demand (a tuning default of 240 cards).
- **Refresh.** On return to a hidden tab and on «Обновить», read the channel list and re-read around the visible slot. No polling.
- **Film Detail and back.** A film opened from the section carries `return=/guide…`; `ReturnHome` accepts the closed set of paths `/` and `/guide` (never another path or origin) and labels the link «К программе». Back restores the loaded feed and scroll from memory; after a reload it re-reads around the slot kept in history state.
- **Channel on Film Detail.** A show's channel name links to `/guide?channel=<channel_id>` by id, never by name, within the existing history handling. A show without a `channelId` (saved mirror copy) stays plain text.
- **Navigation.** «Программа» becomes the fifth entry of the main navigation, after «События», with the same rules as the others (carries `return`, marked `aria-current`). It must still fit one row at 390 px. This qualifies the «exactly four entries» of the ADR 0271 amendment of 23 December 2026.
- **Mobile (at most 760 px).** The sidebar is a «Каналы: <selected>» button that opens the same list as a panel, with its counters; the feed is one column.
- **Missing data.** No poster: the existing placeholder. No prediction or rating: no badge. An unread section: named («Оценки сейчас недоступны»), never drawn as none.

### 6. Failures and coverage

| State | Condition | UI |
| --- | --- | --- |
| loading | request in flight | skeleton cards; the sidebar and the feed load independently |
| complete and empty | read complete, no accepted show | «В этом окне нет известных показов фильмов на этом канале», with the horizon note |
| partial | `reference_less_run`, `unbound_rows`, `stale_binding`, `identity_fanout`, `channel_catalog_unavailable` | notice «Показаны не все фильмы»; an empty feed says «Показы неизвестны: расписание неполное», never «нет показов» |
| updating | pinned run not marked replayed (`replay_not_complete`) | notice «Программа обновляется», carried rows shown |
| unavailable | marker not `d1`/`open`, no published generation, Film/Person gate closed, schema absent, read error, row cap | `503` with the typed reason; «Программу сейчас прочитать не удалось» and «Повторить». Cards already loaded stay, labelled as possibly outdated; nothing is appended |
| stale | revision changed | `409`, silent resync (decision 4) |

No R2 mirror, programme document or other legacy bridge is a fallback. No route writes or repairs.

### 7. Not decided here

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
| Cursor bound to the generation number only | Rows change inside a generation. |
| Cursor bound to `asOf` (ADR 0248 decision 10 for lists) | Freezes the window end; a feed read over hours would miss what entered and keep what expired. |
| Offset or day-based pages | Unstable under inserts; day size varies from a few to thousands of cards. |
| A separate channel page | Excluded by the approved UX. |

## Access patterns

| Read | Bound | Cost evidence |
| --- | --- | --- |
| Page, all channels | range seek on `(programme_run_id, start_ms)` from the cursor, `LIMIT` (two runs under carry-over) | 0.05 ms locally, one run |
| Page, one channel | same index, filtered by channel; worst case the run's window rows (a channel with few shows) | 5.5 ms locally on 19,214 rows |
| Revision token | the run's rows through the same index (two runs under carry-over) | 7 ms locally, one run |
| Identity for a page | only the page's stored Films | not measured |
| Channel list | the window rows and their identity set, one batch, 40,000-row cap | 266,881 rows read, 573 ms median, 710 ms p95 locally, for a window ending at +24 h |
| Card composition | at most 96 Films, set-wise by primary or indexed key | not measured |

Nothing scans the catalog or older generations. The 168-hour bound adds the stored Watchlist rows beyond +24 hours to the channel list read; their number was not measured. The implementation measures `rows_read` and latency on a production-size synthetic database and, after delivery, in production by authorized read. The channel index is added only if a one-channel page is shown to be slow; it would then need an owner-assigned migration number and a separate apply approval. Workers Paid is the cost baseline; no Free quota is applied.

## Consequences

- One new read entry point, one extended one, one card composition and one UI section. No table, column, index, writer, queue, flag or schedule.
- The product now has two display horizons: 24 hours on the main page and 7 days (partial) here. A Watchlist Film can have a future card here while the main page does not call it «Скоро».
- The canonical availability contract gets a second consumer family before Finds and Film Detail move to it, so for some time «Программа» can differ from them on refused or unattached rows.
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
| New publication; same-run insert, delete, bind | `409`, resync, anchor kept, no mixed revisions, no loop |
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

1. **Reader:** page of shows, the window parameter and accepted rows of the window read, effective rows, revision token, tests and plans. Inert.
2. **Card composition by `film.id`:** bounded batch with per-section states. Inert.
3. **API:** the two routes, cursor, typed errors, GET audit, API reference.
4. **UI section:** `/guide`, sidebar, feed, per-show card extracted from `card()`, horizon note, mobile, navigation, `ReturnHome`, EPG horizons reference, Visual QA. Depends on 1 to 3.
5. **Film Detail channel link.** Depends on 4.
6. **Acceptance:** natural-use check and production cost measurement by authorized read, across one publication.

## Evidence

- **Original decision:** not recorded (Proposed). UX scope: [AIR-1009](https://trello.com/c/XVycwjvf).
- **Implementation:** none.
- **Dated verification:** [23 December 2026 observations and offline plans](../evidence/guide/air-1009-pinned-run-shape-2026-12-23.md).
- **Uncertainty:** production latency and `rows_read` of every new read; the cost of identity capture and card composition for a page; how often the window read is `complete`; the replay duration; how many rows lie beyond +24 hours; whether the channel tables are fully populated in production; how often rows move inside a generation, and so how often a resync happens.

## Follow-ups

Favourite channels (AIR-1010); moving Finds and Film Detail to the canonical reader (ADR 0248's own cards).
