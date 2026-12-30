# Letterboxd Diary viewing history — contract

[AIR-51](https://trello.com/c/33d4hKJ3), [ADR 0049](../../adr/0049-letterboxd-diary-viewing-history.md). The routine read is the profile RSS feed ([ADR 0275](../../adr/0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md)); descriptions of day entries and pages below apply to entries the earlier page reader stored and to the merge functions that still handle them. Code: [`src/letterboxd-diary.js`](../../../src/letterboxd-diary.js). `LETTERBOXD_DIARY_HISTORY` is retired ([ADR 0075](../../adr/0075-retire-letterboxd-diary-history-switch.md), [feature flags](../feature-flags.md)): a migrated ratings run reads the feed whatever the binding holds.

The owner's public Letterboxd Diary is read into a viewing history. A viewing with a viewing id is its own entry, and the feed stores only such viewings. Rows without one, stored by the earlier page reader, are one entry per film and day that counts its viewings, a lower bound unless one page held the whole day. Without a viewing id the per-viewing granularity is lost: two viewings of a film on one day keep only their count, their ratings in page order and how many rows were marked re-watch, not which viewing was which. The history is kept apart from the current rating. The ratings run turns what the feed read proves into watched and rating facts ([ADR 0054](../../adr/0054-diary-first-epg-ratings.md), [ADR 0074](../../adr/0074-retire-ratings-pipeline-switch.md), [below](#rating-facts)). The EPG commit does not. Absence from the diary means nothing.

## Source

The routine source is the profile RSS feed ([ADR 0275](../../adr/0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md) step 2). The HTML Diary page is not requested and its row parser is removed (step 3); the merge functions `src/personal-diary.js` loads stay.

- **One request per run:** `GET https://letterboxd.com/<user>/rss/` from the Worker, with a 15 s timeout, no redirect followed, no retry, no challenge handling and no header, address or browser imitation beyond the reader's own. The shared cooldown coordinator applies; the URL is in the `letterboxd:diary` class. A challenge or refusal is `blocked`.
- **Viewings:** only items with a valid `letterboxd:watchedDate`; every other item is ignored. Fields read: `guid`, `link` (slug), `letterboxd:watchedDate`, `letterboxd:memberRating` (0.5 to 5 in half steps), `letterboxd:rewatch` (`Yes`, `No`, else `unknown`), `letterboxd:filmTitle`, `letterboxd:filmYear`, `tmdb:movieId`, `tmdb:tvId`.
- **Viewing id:** the number of a `guid` `letterboxd-watch-<n>` keys the entry as `viewing:<n>`. The number of a `letterboxd-review-<n>` item is keyed the same way, but it is **not verified** to be a viewing id, so such an item has the stricter merge rule below. An item with neither form is counted `unresolved` and not stored.
- **Stored history first:** an entry `viewing:<id>` of the item's viewing id names the Film, whatever movie id the item states now.
- **No duplicate Film:** a movie no Film claims by TMDB id is **not** admitted (counted `unresolved`) when an item with that movie id has a stored viewing, or its slug is tied to a stored entry, a `letterboxd_slug` claim, a lid-only admission (`film_lid_admission`) or a Film's Letterboxd permalink (`film_metadata.url`). Nothing is tied by title. **Limit:** a Film known only by a lid with none of these slug records cannot be tied from stored data, and the movie would be admitted again.
- **Film:** `tmdb:movieId` is resolved to `film.id` through the trusted, non-conflicting `tmdb` claim (`src/letterboxd-diary-feed.js`). A movie no Film claims is admitted through canonical Film admission from the verified TMDB movie (proof kind `letterboxd_diary_tmdb`, claim source `letterboxd_diary`; documentaries, concerts and adult titles are not admitted). The entry's `lid` is the Film's one trusted Letterboxd id, or none. No Letterboxd film page is read and nothing is guessed from a title or slug.
- **TV items** ([ADR 0275](../../adr/0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md#amendment-2026-12-30-a-tv-item-is-a-viewing-of-the-film-that-holds-its-tv-id), amendment of 2026-12-30): an item with `tmdb:tvId` is a viewing of the one Film that holds that id as a trusted, non-conflicting `tmdb_tv` claim, when no other claim row of the id exists and the Film is not merged away. A stored entry of the viewing id names the Film first. A removed Film receives the viewing and its facts like every personal fact that arrives after a removal ([ADR 0311](../../adr/0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)). It is stored, keyed and merged as a movie viewing. A TV item admits no Film and asks TMDB nothing. A Film with a Letterboxd id gets the [rating facts](#rating-facts) as usual; **one without gets the viewing only**. Its Letterboxd page is not checked for a movie id.
- **Not stored:** a TV item that names no Film this way or has no viewing id (`counts.tv`), and a movie that cannot be resolved or admitted now (`counts.unresolved`). Each is tried again while it stays in the feed. An item under a retired movie id (ADR 0057), or under a former id that is not followed (below), is counted `unresolved` too; the archive import still attributes it by the Letterboxd id.
- **Replaced movie ids** ([ADR 0275](../../adr/0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md#amendment-2026-12-30-a-replaced-movie-id-names-the-successor-film), amendment of 2026-12-30): a movie id with no `tmdb` claim that exactly one Film keeps as `tmdb_dead` (ADR 0305) names that Film when it holds a trusted successor movie claim with no other claim row. The viewing and its facts are written under the successor; no claim is written. A TV successor and an id two Films left are not followed. The lookup is one statement, only for an id no claim names.
- **Window and gaps:** the feed holds the latest entries (10 observed), without paging. When the history is not empty, no viewing id of the feed is already stored and no item of it falls on a Film and date of a `day:` entry (a day the [archive import](letterboxd-export.md#import-job) or the old page reader stored), the read still succeeds, and the run and its ratings Event record `feed_gap {lastStoredDate, feedOldestDate, feedNewestDate}`, written to the run record before the history. A gap is filled from the owner's export. Absence from the feed proves nothing, and an edit of an entry that has left the window is not seen.

## Records — `letterboxd/diary/history.json`

`{schemaVersion: 1, entries: {<key>: entry}}`. Writes are compare-and-swap, one page at a time.

| Field | Meaning |
| --- | --- |
| `key`, `keyBasis` | `viewing:<id>` (`viewing_id`) when the row carries a viewing id: one entry per viewing. Otherwise `day:<lid:…\|slug:…>\|<watchedDate>` (`identity_date`): one entry per film and day that counts its viewings, because without an id two viewings of one film on one day cannot be told apart |
| `source` | `letterboxd_diary` |
| `identity` | `{type: 'letterboxd_lid', value}`, or `null` (unresolved: never linked to a film) |
| `aliases` | `[{type: 'letterboxd_slug', value, firstObservedAt}]`, an observation of that row only. `firstObservedAt` is the read that first saw this slug on the entry; an alias written before it was added has none. The lifecycle reader turns a slug of an entry with a lid into an `observed` `letterboxd_slug` alias of that Film ([ADR 0052](../../adr/0052-letterboxd-slug-film-alias.md)) |
| `viewingId` | The viewing id, or `null` |
| `watchedDate` | `YYYY-MM-DD` from the diary. It is not `observedAt` |
| `viewings`, `viewingsCertain` | How many diary rows the entry stands for (1 for a viewing-id entry). Counted within one page only, because pages are separate requests and a row can repeat on, or vanish from, the next page. `viewingsCertain` is true once one page held the whole day: page 1 or a first row with another date, and the last diary page or a last row with another date. Otherwise the count is a lower bound |
| `ratingAtEntry`, `ratingsAtEntry` | The rating on the entry (`null` when unrated, and `null` for a day entry with more than one viewing), and the ratings of the day's rows in diary order. Neither is the current rating |
| `rewatch` | `true` (any counted row marked re-watch), `false` (all marked not) or `unknown` |
| `rewatchRows`, `rewatchUnknownRows` | Day entries: how many counted rows were marked re-watch, and how many had no marker. From the latest certain read; an uncertain read only raises `rewatchRows`, a lower bound |
| `firstObservedAt`, `observedAt`, `page` | First and latest read, and the page it was seen on |
| `changes` | Up to ten `{field, from, to, observedAt}`, recorded when the entry's rating or re-watch marker changed |

Every entry written from the feed also names its Film (`filmId`); in D1 that is the row's `film_id`, and `identity_lid` may be empty.

**Merge rules:**
- **Across both key bases (ADR 0275 decision 3, changed by [ADR 0292](../../adr/0292-letterboxd-archive-import-is-one-server-side-job.md) section 5).** Before merging, the stored entries of the same Film and watched date are looked up. A feed item with a new key takes one viewing over from a `day:` entry of that Film and date, in the same write: the entry loses one viewing and its unattributable ratings, and is removed at zero. A review item takes over the same way (the count of the day does not change, so its unverified number cannot double it). When no `day:` entry has a viewing left, a review item is a `conflict` and changes nothing if that Film and date have any entry. A key stored under another Film is a `conflict` too. A refused item proves no fact. An item that was a second viewing logged after the export leaves the day one short until the next import.
- **A new key** is added.
- **A known viewing id** keeps its identity. A row with another lid or date under the same id is counted as a `conflict` and changes nothing.
- **A day entry's count only grows.** A cut read (lower bound) never lowers it. A page shift or a row repeated by a diary change between two page requests never adds a viewing, because a day is counted within one page, never summed across pages. A count grown by an uncertain read sets `viewingsCertain` back to false. A certain count below the stored count, certain or not, is a `conflict` and changes nothing, so a stored lower bound is never turned into a false exact count. Ratings and re-watch rows follow the latest certain read.
- **Edits.** A different rating, or a known re-watch value, is recorded as a change. A slug is added as an alias.
- **Never deleted.** Entries are not removed: a row missing from a page proves nothing.
- **Rows without a key** are not stored, but are counted in `undated` or `unresolved`. These are rows without a date, or without both lid and slug.

## Run state — `letterboxd/diary/state.json`

| Field | Meaning |
| --- | --- |
| `lastAttemptAt`, `lastSuccessAt`, `lastFailureAt` | A failed, blocked or rate-limited run moves only `lastFailureAt` |
| `lastOutcome` | `recent_window` (the feed was read; the daily window, not a complete diary), `partial` (the feed was not read), `blocked` (403 or challenge), `rate_limited` (429), `failed` (other HTTP, a fetch or body-read error, a facts-write error, or a document that is not a complete RSS feed with items). Such an answer is never read as an empty diary, so it fails and keeps the coverage; a feed whose items are all non-viewings is a successful empty read. A stored `complete` from an older reader is left as stored and does not plan a read |
| `stopReason` | `recent_window_only`, `step_budget` (the lease was too short to start the request), `lease_lost`, `http_<status>_page_1`, `challenge_page_1`, `resolve:<message>_page_1`, `fetch:<message>`, `read:<message>_page_1`, `unrecognized_page_1`, `after_page:<message>_page_1`. A stored cursor may still say `page_budget`, `overlap` or `page_limit`; those do not select a URL |
| `counts` | `pages`, `rows` (viewing items), `added`, `unchanged`, `updated`, `conflicts`, `unresolved`, `tv`, `undated` of the run, and `overflowSuspected`: true exactly when the read recorded `feed_gap`. It is not a count of missed viewings |
| `coverage` | `newestWatchedDate`, `oldestWatchedDate`, `reachedEnd` (this reader never sets it), `window` (`recent` after a write of this reader) |
| `resumePage` | Kept as stored, including a page number written by the older reader. This reader never advances it and never fetches it. `null` when none is stored |

**Run order, one feed read:**
1. Read the feed, unless `beforePage` returns false: then `partial` / `step_budget`, and `next` asks the caller to try again. (Stop reasons keep the `_page_1` suffix their readers match.)
2. Resolve each item to its Film (admitting unknown movies while the step has time; a TV item admits nothing).
3. Record a `feed_gap`, then commit the history, the facts and the cursor. `onPage` returning false ends `lease_lost`.
4. A read is `recent_window` / `recent_window_only`. `lastSuccessAt` moves only then.

**Crash and failure behavior:**
- The history is committed before the state write. A killed run repeats the read and adds nothing already stored.
- A failure stops the run at once. It keeps the history and `lastSuccessAt`.

**Conditional writes and the merge form.** Every `state.json` write is a compare-and-swap on the version read, retried on a conflict.
- **Version 1** (no `writer`): the run's state replaces the stored one, last writer wins, as before the merge form existed.
- **Merge form** (`schemaVersion: 2` with `writer {runId, step}`): the only form the ratings pipeline accepts ([ADR 0161](../../adr/0161-retire-ratings-storage-migration.md)); nothing in the Worker creates it from a version 1 cursor. The ratings run merges its state into the stored one. The inline EPG stage that wrote `step: inline` is removed ([ADR 0074](../../adr/0074-retire-ratings-pipeline-switch.md)). The merge is:
  - **Progress is a join.** `newestWatchedDate` the later, `oldestWatchedDate` the earlier, `reachedEnd` either, `resumePage` the larger (an absent page counts as page 2) and `null` once `reachedEnd`. `coverage.window: recent` is kept once either side has it, and omitted when both sides lack it. No late or repeated write moves `reachedEnd` or `resumePage` back. Neither one is a fetch plan ([ADR 0067](../../adr/0067-diary-recent-window.md)).
  - **Diagnostics are one record.** `lastOutcome`, `stopReason`, `counts` and `writer` come from the write ordered last by (`lastAttemptAt`, `writer.runId`, `writer.step`, content); `lastAttemptAt`, `lastSuccessAt` and `lastFailureAt` are each the later. Diagnostics never plan a read.
  - **Canonical bytes.** The merge is commutative, associative and idempotent, and keys are sorted, so equal states are equal bytes.
  - **Per-page joins.** The separate run joins progress after each page; such a join carries no `lastAttemptAt` and never wins the diagnostics. On a version 1 cursor it writes nothing.
- **No write turns a merge-form cursor back into version 1.** A cursor found at version 1 after the migration recorded it is reported `migration: regressed` by `ratings_sync_status`.

**Coverage limit.** A bulk back-dated log or many missed slots can exceed the feed window. `feed_gap` is the only automatic signal; those viewings come from the owner's export, through the [archive import](letterboxd-export.md#import-job). `reachedEnd` is not a claim of a full scan.

## In the ratings run

The EPG commit does not run this stage ([ADR 0074](../../adr/0074-retire-ratings-pipeline-switch.md)). The [ratings run](letterboxd-ratings.md#separate-ratings-pipeline) reads the Diary feed once on supported storage, whatever the retired `RATINGS_PIPELINE` and `LETTERBOXD_DIARY_HISTORY` bindings hold ([ADR 0075](../../adr/0075-retire-letterboxd-diary-history-switch.md)). The public films list is not requested ([ADR 0054](../../adr/0054-diary-first-epg-ratings.md)). A step that already checkpointed that page does not fetch again. `more` retries the same page only when it was not started. After the page it joins its progress into the cursor, so a killed step loses at most the page in flight. A `recent_window` is a finished diary phase, not an error. When migration is not complete the commit publishes and does not read Diary. `enabled` on the read API is this capability. It is not a fetch and not proof the binding is absent.

- **Summary.** It is on the ratings run record, not in `sync.json`. It holds `outcome`, `stopReason`, `counts`, `resumePage`, `coverage` and `at`, plus `facts`:
  - `rated`, `unrated`, and `ambiguous` / `partial` (both stay 0: this reader does not produce those states);
  - `films`, `written`, `unchanged`, `older`, `skipped`, `conflicts`: the write outcomes;
  - `enabled`: always `true`; the former `LETTERBOXD_FACTS` switch is retired ([ADR 0055](../../adr/0055-retire-letterboxd-facts-switch.md)) and kept in the summary for its readers.
  - `historicalCoverage: incomplete` on a finished recent window.
- **Never fatal to EPG.** The stage is not part of the commit. A blocked, rate-limited or failed Diary ends the ratings run as `error` with that cause, and keeps every stored fact. An absent or off binding does not skip the page or finish the run as `diary_off`.

## Rating facts

After the history commit, the films of the read become facts, by Film: keyed by lid, or `tmdb_<n>` when the Film has none (a TV viewing of a Film without a lid proves no fact). `LetterboxdDiary.ratingEvidence` reads the items of this read only. An item refused by the merge rule proves nothing, and then the same Film's older days prove nothing either.

| Evidence | Condition | Fact |
| --- | --- | --- |
| `rated` | The Film's latest watched date in the read has an item with a rating. The value is that of the **highest viewing id** that shows one (ADR 0275 decision 5); the feed order is not used | `watched: true` and `rating` |
| `unrated` | No item of that date shows a rating | `watched: true` only |

`ambiguous` and `partial` are not produced. The summary counters stay and stay 0. A same-day disagreement is not a conflict and not a reason to skip the rating. Both viewing-id rows stay in the history. `viewingCountExact: false` is reported on its own and does not cancel the rating.

- **Never an older day.** An older day on the page never stands in for the latest one.
- **Films without a lid.** Their facts are written by the TMDB claim of the same Film. Such viewings are read by film id: the film history API (and the film page's Diary block, which is built from it) and `GET /api/letterboxd/diary?filmId=film:…`. The removal lookup is keyed by the lid of a Watchlist removal and reads the facts of that lid's Film, so it needs no separate path. A slug never links ([ADR 0052](../../adr/0052-letterboxd-slug-film-alias.md)).
- **Observation.** Both facts are observations with `source: letterboxd_diary`, `observedAt` set to the watched date at `00:00:00.000Z`, and `sourceRef: diary:<entry keys>`. The rating observation also carries `ingestedAt`, the attempt's start.
  - A reread of the same value and source reference is the same observation (`ingestedAt` is not part of the observation id), so nothing is written.
  - A later read of a different rating on that same watched date replaces the earlier diary rating, including when the second read is days afterwards and the Diary row still shows the original watched date. A late write of an earlier read does not. A diary rating stored without `ingestedAt` loses to one that has it. The same value read again is the same observation.
  - Any newer observation from another source wins: a film page, the owner, a films-list summary floor, or a newer diary date. The rating is never rolled back to an older diary value, and it is never dated at the sync time.
  - `ratingHistory` gets `first_observed` or `changed` only when the effective rating changes. A later read that returns to a rating already in the list appends another `changed`. An identical reread of the value that is already current, a compare-and-swap retry of the transition just written, and a late write of an earlier read append nothing.
- **Batch writer.** `LetterboxdFacts.applyDiaryEvidence` writes one batch per page:
  - one links compare-and-swap;
  - one record compare-and-swap per film whose derived view index does not already show the same watched and rating;
- **Failure.** A failed write stops the run (`stopReason: after_page:<message>_page_1`), so the next run reads the feed again.
- **Removal events.** They get the proved ratings first, as the film's effective rating. The removal lookup then runs only for removed films without one. A stored rating without diary proof does not spare the lookup.

## Read API

`GET /api/letterboxd/diary[?filmId=<lid>]` reads only: no Letterboxd request, no write.

It returns:
- `enabled`, `state`, `entries`, `unresolvedEntries`, and `films` (how many films have entries);
- with `filmId`: `film {viewingCount, viewingCountExact, lastWatchedAt, rewatches, rewatchesExact, entries[]}`, newest first. `viewingCount` sums the entries' `viewings`; `viewingCountExact` is false while any of them is a lower bound. `rewatches` counts rows marked re-watch (`rewatchRows` of day entries, `rewatch: true` of viewing-id entries); `rewatchesExact` is false while any count is a lower bound or any counted row has an unknown marker.

An invalid `filmId` answers 400.

The [film history API](../api/film-history.md) reads the same history: entries whose `identity` lid is the film's, or whose stored film id is the film's (`linkedVia: film_id`), as `diary_viewing` events in its chronology. A slug alias never links one. The film page shows that chronology; Finds and predictions do not consume the Diary history.

## Storage authority and D1

R2 is the authority for these objects. A D1 projection follows the storage-neutral record above when [AIR-275](https://trello.com/c/4x7hH0gI) adds one; this contract does not create a D1 table or change authority.

## Rollback

Setting `LETTERBOXD_DIARY_HISTORY` to `off`, or deleting the binding, does not stop the Diary read on a ratings run ([ADR 0075](../../adr/0075-retire-letterboxd-diary-history-switch.md)). After the binding is deleted, code from before that retirement skips Diary when the binding is absent, so that code must not be deployed until `LETTERBOXD_DIARY_HISTORY=on` is restored and read back. A code revert of ADR 0275 steps 3 and 2 restores the Diary page read; viewings stored from the feed stay and share the same keys. A code revert does not restore R2 history, the cursor, facts or the removal queue.

- **Facts written from the diary:** kept. They are ordinary observations that newer ones replace.
- **Stored history:** kept.
- **Historical gate-off (AIR-51):** turning the binding off used to make the stage request nothing. That is not the current rollback.
- **Deleting the objects** is a separate owner-approved storage operation. This contract does not do it.
