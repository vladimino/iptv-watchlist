# ADR 0288: «Программа» shows one channel at a time, with owner filters and compact cards

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2071#issuecomment-8009067566
**Amendment 1:** Accepted 2026-12-23 (AIR-1044); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2090#issuecomment-8012419146); see [Amendment 1](#amendment-1-2026-12-23-the-tree-lists-only-channels-with-a-matching-show)  
**Amendment 2:** Accepted 2026-12-24 (AIR-1044); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2119#issuecomment-8029991198); see [Amendment 2](#amendment-2-2026-12-24-the-selected-channel-stays-visible)  
**Amendment 3:** Accepted 2026-12-24 (AIR-1044); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2126#issuecomment-8032089513); see [Amendment 3](#amendment-3-2026-12-24-what-can-be-watched-is-bright-no-bell-on-a-card)  
**Amendment 4:** Accepted 2026-12-24 (AIR-1106); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2200#issuecomment-8046865379); see [Amendment 4](#amendment-4-2026-12-24-the-shared-filter-controls)  
**Amendment 5:** Accepted 2026-12-25 (AIR-1145); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2257#issuecomment-8063261088); see [Amendment 5](#amendment-5-2026-12-25-the-initial-window-is-not-part-of-this-record)  
**Amendment 6:** Accepted 2026-12-26 (AIR-1203); [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2402#issuecomment-8105002471); see [Amendment 6](#amendment-6-2026-12-26-filter-labels-are-not-part-of-this-record)  
**Related work:** [AIR-1044](https://trello.com/c/UWepTRcF)
**Supersedes:** None. It amends decisions 1, 4, 5 and 7 of [ADR 0284](0284-programme-section-choose-films-by-tv-channel.md).
**Superseded by:** None

## Context

The owner saw the delivered «Программа» section of ADR 0284 and accepted a second mockup on 23 December 2026: the feed of all channels and the full Film Card made choosing slow.

## Decision

1. **Navigation order**, everywhere it exists: «Главная», «Программа», «Фильмы», «Люди», «События».
2. **Sidebar:** channel search; two segmented filters «В Watchlist» and «Просмотрено», each «Все / Да / Нет», default «Все»; a header «Все каналы» styled as a category, which is not a selection and collapses or expands every category; collapsible categories with distinct uppercase header rows, channels indented. The selected channel is marked by a background tint and lime text. Its category is open initially. Amended by [Amendment 1](#amendment-1-2026-12-23-the-tree-lists-only-channels-with-a-matching-show) and [Amendment 2](#amendment-2-2026-12-24-the-selected-channel-stays-visible). The filter names and controls and «Сбросить» are amended by [Amendment 4](#amendment-4-2026-12-24-the-shared-filter-controls).
3. **The feed always shows exactly one channel.** `/guide` without `?channel=` selects the last chosen channel (kept in browser storage), else the first channel of the first category, and writes it into the address. `?channel=<channel_id>` stays the permanent link.
4. **Header:** «Программа» and the live availability window of the loaded index («Архив с … · Программа до …»). No intro text and no «Обновить» button; the index is still read again on return to a hidden tab. Paging buttons are «Более ранние» and «Более поздние». Days have prominent separators with a rule.
5. **Compact card** (about 130 px on a desktop, five on a 1400×850 screen): time column, small poster (64×96, 52×78 on a phone), title with year, runtime and genres, synopsis clamped to two lines, one line of director and cast with person links, «Ещё»/«Свернуть». A status only on the show on air («В эфире · запись ≈ HH:MM», a progress bar, a lime border); no status for past or future shows, no channel name, no «Прогноз сейчас недоступен» line. Past cards are dimmer (replaced by [Amendment 3](#amendment-3-2026-12-24-what-can-be-watched-is-bright-no-bell-on-a-card)). Existing mood chips, personal rating, forecast and the «started» control stay, compactly.
6. **Filters work over the whole feed of the channel**, including paging, anchoring and restore on Back and reload. Sidebar channel and category counters count only the shows that match. An empty result says «На этом канале нет показов под выбранные фильтры.»
7. **Phone** (at most 760 px): a button «<channel> · фильтры» opens the sidebar.

8. **Live state.** While the guide is on screen and its tab visible, the index is read again at least every 10 minutes, by the same path as the return to a hidden tab: channel, filters, scroll position and opened cards stay, a running read is not doubled. The progress bar, the show on air and the «Архив с …» line move by the clock without a request. This replaces «no polling» of ADR 0284 for this screen only.

### Data of the filters

Each `films` entry of `GET /api/guide/index` is `[filmId, runtimeMinutes|null, watchlist, watched]`, `watchlist` and `watched` each `1`, `0` or `null`; `facts: {watchlist, watched}` is `'ok'` or `'unavailable'`. `null` matches «Все» only. A fact that is not `'ok'` disables its filter with «сейчас недоступно» and counts as «Все».

### Consequences for the screen of ADR 0284

The initial window and scroll position are interface behaviour, described in [UI and read models](../architecture/ui-and-read-models.md) ([Amendment 5](#amendment-5-2026-12-25-the-initial-window-is-not-part-of-this-record)). Back and a reload still return to the saved position. The horizon note of ADR 0284 decision 4 stays at the end of the feed and in an empty feed, and is no longer repeated at the start of the future part.

## Kept from ADR 0285 Amendment 1

The «Особо жду» bell and filter that [ADR 0285](0285-anticipated-films-are-a-separate-owner-preference.md#amendment-1-2026-12-23-the-bell-and-the-filter-are-also-on-программа) Amendment 1 puts on this section are kept as that amendment decides; this record takes no new owner decision on them. In the compact design the bell is under the «started» control of the card, and the filter is a third sidebar control, «Все / Да», beside the two filters of decision 2. Its «Да» works over the whole feed of the channel together with them (decision 6), counters included.

## Unchanged

The window of the index, the reads, show and Film identity, the effective rows, the order, paging sizes, and the failure states are those of ADR 0284.

## Amendment 1 (2026-12-23): the tree lists only channels with a matching show

Owner request after first use. A channel whose counter is 0 is not listed in the sidebar tree, nor is a category left without a channel. The selected channel stays listed, and an uncounted «Особо жду» list («—») hides nothing.

## Amendment 2 (2026-12-24): the selected channel stays visible

Owner feedback: with the categories closed the selected channel could not be told. The selected channel is named above the feed, under the availability window; the category that holds it is marked as selected, open or closed. «Все каналы» is a header with the total under the filters and no longer collapses or expands the categories (amends item 2).

## Amendment 3 (2026-12-24): what can be watched is bright; no bell on a card

**Status:** Accepted 2026-12-24. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2126#issuecomment-8032089513). Card: [AIR-1044](https://trello.com/c/UWepTRcF).

- A show that has started is in the archive and its card is bright; a show that has not started is dimmed. The show on air keeps its status, bar and lime border.
- Until a show ends, on air included, its card carries the hourglass of the «Скоро» films in its top right corner, not on the poster.
- No «оригинальное название» line under a title.
- One badge in the corner of a card: my rating, else the forecast with its confidence, drawn as a dashed outline so that the two are not confused; the forecast chip beside the facts is gone.
- No «Особо жду» bell on the card: the bell is for waiting until a catalog Film appears in the programme ([ADR 0285 Amendment 4](0285-anticipated-films-are-a-separate-owner-preference.md#amendment-4-2026-12-24-no-bell-on-the-программа-cards)). The «Особо жду» filter of the section stays. This replaces the bell part of «Kept from ADR 0285 Amendment 1».


## Amendment 4 (2026-12-24): the shared filter controls

**Status:** Accepted 2026-12-24. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2200#issuecomment-8046865379). Card: AIR-1106.

The owner accepted one mockup for the filter sidebars of the main page, «Фильмы» and «Программа». For this section it amends decision 2 and the filter part of «Kept from ADR 0285 Amendment 1»:

- Filter labels, values' wording and control types are not part of this record ([Amendment 6](#amendment-6-2026-12-26-filter-labels-are-not-part-of-this-record)). The `watched` and `watchlist` facts, what each value matches and the stored choice are unchanged, as is `anticipated=1`.
- The sidebar has «Сбросить», with the number of selected filters. It clears the three filters and keeps the selected channel. The phone button says that number too.

## Amendment 5 (2026-12-25): the initial window is not part of this record

**Status:** Accepted 2026-12-25. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2257#issuecomment-8063261088). Card: [AIR-1145](https://trello.com/c/cOSYMpvQ).

The statements about the number of shows in the first view, its scroll position and how a short view is refilled are removed. They are interface behaviour, described in [UI and read models](../architecture/ui-and-read-models.md).

## Amendment 6 (2026-12-26): filter labels are not part of this record

**Status:** Accepted 2026-12-26. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2402#issuecomment-8105002471). Card: [AIR-1203](https://trello.com/c/QBx6lieo).

The labels, value wording and control types of the sidebar filters are removed from this record. They are interface design, described in [UI and read models](../architecture/ui-and-read-models.md).
