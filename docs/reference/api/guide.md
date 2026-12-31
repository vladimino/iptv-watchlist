# «Программа»: the window index and the Film cards

MCP `programme_search` (AIR-1087) reuses this window read through `guideProgrammeSearch`: the shows that start in a time range, filtered by channel, title match, watched and Watchlist marks, keyset-paged by `(start, channel, Film)`, at most 24 with their card facts. It adds no HTTP route. See [MCP](mcp.md#mcpsite-programme-watchlist-finds-and-events-air-1087).

The section has two read routes and, for the owner's correction of a title match, one [write route](#post-apiairing-correction) with its [title search](#get-apiairing-correctionfilmsq) and [TMDB search](#post-apiairing-correctiontmdb). Two read-only routes of the «Программа» section ([ADR 0284](../../adr/0284-programme-section-choose-films-by-tv-channel.md), `src/guide-route.js`). `GET` and `HEAD`, under the same Access boundary as the other user reads, `Cache-Control: no-store`. Neither of the two writes, repairs, reads R2 as authority or calls a provider; a `HEAD` answers the status of the `GET` without a body. A typed `503` of either route writes the usual `user_read_refused` log line.

## `GET /api/guide/index[?channel=<channel_id>]`

Every accepted show of the window `[asOf − 72 h, asOf + 168 h)`, without card facts beyond the two marks a client filters by (Watchlist, watched). The read is `readGuideWindow` ([availability contract](../domain/film-availability.md)); channel names and categories are joined from the channel snapshot (`epg_channel`, `epg_channel_category`) by `channelId`.

```json
{"asOf": 1766400000000, "epoch": "[\"run\",5,null,true]", "state": "complete", "reasons": [],
 "window": {"fromMs": 1766140800000, "toMs": 1767004800000},
 "categories": [{"key": "кино", "name": "Кино", "position": 0}],
 "channels": [{"channelId": "ch001", "name": "Первый", "category": "кино", "shows": [[1766390000, 1766397200, 0], [1766400000, null, 0, {"basis": "title_duration", "matchReason": "…"}]]}],
 "films": [["film:tmdb:1", 100, 1, 0]],
 "facts": {"watchlist": "ok", "watched": "ok"},
 "selected": null}
```

- While the [rarity projection](catalog.md#airing-rarity-air-1272) answers, each film also has a fifth element, `1` (`rare`) or `0` (not rare or unknown), and `facts.rare` is `"ok"`. Otherwise both are absent. It is one set read over the window's Films; the client's «Редкие гости» filter uses it.
- `asOf`, `window` are milliseconds; `start` and `end` of a show are Unix seconds, `end` may be `null`. The fourth element is present only where there is something to say: `basis` and `matchReason` where `basis` is `title_duration` (the page's «≈» hint, [ADR 0284 Amendment 1](../../adr/0284-programme-section-choose-films-by-tv-channel.md#amendment-1-accepted-air-1102-the-shows-fourth-element-only-for-a-title_duration-match)), and `correct: 1` on a title-matched show (`title_year`, `title_unique`, `title_duration`) and on a chosen one (`owner`) while the [correction tables](../data/d1-schema.md#airing-correction-record-and-context-migration-0125-applied-31-dec-2026) exist ([ADR 0333](../../adr/0333-the-owner-corrects-the-title-match-of-one-airing.md)). A show without either has three elements. The third element is a position in `films`; `films` holds `[filmId, runtimeMinutes|null, watchlist, watched]`.
- `watchlist` and `watched` are `1`, `0` or `null`. `watchlist` is membership (`watchlist_film`, under its authority marker); `watched` is the watched mark of the cards (a watched fact or a stored rating, `personal_fact`, only while Personal Stage A is open). `watched: 0` means "no watched mark", also when the history coverage of the Film is incomplete.
- `facts` is `{watchlist, watched}`, each `ok` or `unavailable`. `unavailable` (authority closed, unreadable or moved during the read, or the read failed) makes that element `null` on every Film; it does not fail the request and changes neither `state` nor `reasons`. `epoch` does not cover these two marks.
- `epoch` is opaque: compare it as a whole. It is a freshness hint. Once a correction was pressed it also holds the newest press number.
- `state` is `complete` or `partial`. `reasons`: `replay_not_complete`, `reference_less_run`, `unbound_rows`, `stale_binding`, `identity_fanout`, `channel_catalog_unavailable`.
- Only channels with a show are listed, ordered by `channelId`; the client orders them for display. `category` is the key of the effective category (owner, else provider) or `null` («Без категории»). `categories` holds only the categories of listed channels, ordered by position.
- A channel missing from a readable catalog keeps the name on the show row and no category. When the catalog cannot be read, `categories` is empty, every `category` is `null`, names are the row names, and `reasons` has `channel_catalog_unavailable`.
- `channel` does not filter the answer. With it, `selected` is `{channelId, name, known}`; `name` may be `null`; `known` is `false` only when a readable catalog and the index both lack the channel. Without it `selected` is `null`.

Errors: `400 {"state": "invalid", "reason": "invalid_channel"}` (empty, over 100 characters, control characters, or given twice). `503 {"state": "unavailable", "reason": …}` with the reader's reason, for example `no_published_generation`, `published_marker_invalid`, `film_person_held`, `availability_schema_absent`, `window_truncated`, `canonical_read_unavailable`. An unreadable index is never an empty list.

## `GET /api/guide/cards?film=<filmId>&film=…`

1 to 24 distinct `film:` ids (`guideFilmCards` in `src/person-page-route.js`). A card holds facts of the Film and of the owner's relation to it, and **no show data**.

`{"asOf": <ms>, "epoch": <string|null>, "films": {"<requested id>": card | {"state": "unavailable", "reason": …}}}`

`epoch` is that of the index, read after the cards; `null` when it cannot be read (the cards are still answered). `reason` is `film_absent`, `redirect_cycle`, `redirect_too_deep` or `film_read_unavailable` (also every card when the Film/Person marker is not open or moved).

A card:

| Field | Shape |
| --- | --- |
| `filmId` | the survivor |
| `title`, `titleState` | the display title or `null`; `resolved`, `title_missing`, `title_conflict`, `unavailable` |
| `originalTitle`, `year`, `runtime`, `genres`, `synopsis`, `poster` | `null` (or `[]` for genres) is unknown; `metadata: {state}` says whether they are stored |
| `links` | `{state, letterboxdLid?, tmdbId?}` |
| `credits` | `{state, directors: [{holder, name, originalName}], actors: […], roles: {directors, actors}}`; `roles.*` is `present`, `absent` or `unavailable` (credited but unnamed, or unread) |
| `prediction` | `{state, value?: {predictedRating, probability4Plus, confidence, stale}}`; `value` only when a prediction is held |
| `chips` | `{state, moodIds, moodGroups, plotMechanics}`; empty lists unless `state` is `present` |
| `personal` | `{state, rating: number\|null, ratingState, watched: {mark, coverage}}` |
| `watchlist` | `{state, member: boolean\|null}` |
| `started` | `{state, id}`; `present`: the control applies and `id` is what `POST /api/started` takes. Whether the mark is on is read from `GET /api/started` |

Every section `state` is `present`, `absent` or `unavailable`; `unavailable` proves nothing and one failed section never fails the request.

`prediction` and `chips` come from the scoped `film_id` Predictions reader. While the Worker's Predictions route seam is `legacy` there is no such reader, and both are `unavailable` on every card.

Errors: `400 {"state": "invalid", "reason": "invalid_film"}` for no id, a malformed id or more than 24.

## `POST /api/airing-correction`

The owner's «Не тот фильм» on one title-matched or chosen show, the choice of another Film for it (of the catalogue or from TMDB), and the immediate «Отменить» of either press ([ADR 0333](../../adr/0333-the-owner-corrects-the-title-match-of-one-airing.md), `src/airing-correction.js`, `src/airing-choice.js`). Owner only: same-origin `Origin`, `Content-Type: application/json`, then the Access JWT verified in the Worker (audience `ADMIN_ACCESS_AUD`, `ADMIN_OWNER_EMAIL`; `403 forbidden` / `not_owner`, `503` while unconfigured) before anything is read. At most 2048 characters. `requestId` (8 to 100 letters, digits or `-`) makes each request idempotent: a repeat answers the same press and appends nothing.

| Request | Effect |
| --- | --- |
| `{"action": "detach", "requestId", "channelId", "startMs", "filmId"}` | `filmId` is the survivor `film:` id of the index, `startMs` the show start in milliseconds. One D1 batch appends the press record, removes this Film's title-matched or chosen rows of the airing from every retained generation and from `airing_history`, and marks its rarity row stale |
| `{"action": "choose", "requestId", "press", "filmId"}` or `{…, "press", "tmdbId"}` | `press` is the live detach of the airing, its newest press; `filmId` is the chosen Film, `tmdbId` a TMDB movie id. A Film without a current catalogue record is [added first](#adding-the-chosen-film). One batch appends the `choose` record, replaces what title matching holds at the airing with one `basis = 'owner'` row (member id for a Watchlist member, else `tmdb_<n>`), puts that Film into `airing_history` where a history row was removed, and marks both Films' rarity rows stale |
| `{"action": "undo", "requestId", "press"}` | `press` is the number a detach or a choice answered. One batch appends the undo record and puts the recorded rows back into the served run and the history where the airing is free. Undoing a choice removes its `owner` row everywhere and leaves the airing detached. Older generations are not refilled. When the undone choice added its Film, that Film is then removed |

The page offers no action on a superseded press. When the reply of a `choose` is lost, it offers only «Повторить», which sends the same `requestId` and learns the outcome.

Success: `200 {"contract": "airing-correction/1", "press": <number>}`. An undo of a press that added its Film also answers `film`: `{"removed": true}` or `{"removed": false, "reason", "reasons"?}`. A refusal writes no press and answers `{"error", "code"}`:

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_request` | Another body shape |
| 409 | `press_superseded` | `undo` of a press while a newer live press of the airing exists: only the newest can be undone |
| 404 | `press_not_found` | `undo` of a number that is no press, `choose` after a number that is no detach |
| 409 | `press_undone` | `choose` after an undone detach |
| 409 | `press_superseded` | `choose` after a detach that is no longer the newest press of the airing |
| 409 | `film_not_offered` | The chosen Film is not offered (see the title search) |
| 409 | `airing_gone` | `detach`: the served run no longer holds a title match or choice of this Film at that channel and start. `choose`: the airing ended more than 72 hours ago, or another row took its slot |
| 409 | `request_conflict` | The `requestId` already recorded another press, or an intent for another movie or airing |
| 409 | `film_removed`, `film_excluded`, `tmdb_retired`, `policy_excluded`, `tmdb_not_found`, `tmdb_unavailable`, `writer_closed`, `removal_unavailable`, `catalogue_unread` | A Film that has to be added: the refusals of [ADR 0313](../../adr/0313-owner-adds-a-missing-film-from-a-limb-card.md) decision 4. Nothing is written |
| 409 | `lease_held` | A Film that has to be added: the Discovery lease is held, or was lost before the admission. No press is written; after a lost lease the intent row stays and a repeat completes the addition |
| 409 | `add_unstored`, `admission_refused`, `film_unresolved` | The addition did not complete. No press is written; after `admission_refused` or `film_unresolved` the intent (and possibly the catalogue row) stays, and a repeat completes it |
| 409 | `repair_in_progress` | An airing-history repair holds the rarity state |
| 503 | `unavailable` | The tables are absent, the published authority is not `d1` / `open`, or a read or write failed |

An unreadable or non-JSON request answers `403` (origin), `415` (type) or `405` (method) as the other owner writes do.

### Adding the chosen Film

A choice whose Film is neither a Watchlist member of the served programme nor has a current movie admission uses the admission of ADR 0313 without an observation or an identity decision (`addFilmForAiring`, `src/admin/limb-add-film.js`). One TMDB movie read; then, under the Discovery lease: the refusals again, an [`airing_press_intent`](../data/d1-schema.md#airing-correction-record-and-context-migration-0125-applied-31-dec-2026) row (`film_added = 1` when no Film holds the movie id, or an unfinished earlier intent of this airing and movie says so), `upsertAdmissions` and `reconcileDiscoveryMovie`. The entry carries TMDB titles only; the EPG title is not learned. The admission row names the request (`airingRequestId` in its payload, the counterpart of `observationKey` in [ADR 0313](../../adr/0313-owner-adds-a-missing-film-from-a-limb-card.md) decision 7). A repeat of the request reads the intent; a new request for the same airing and movie keeps `film_added` from an intent that has no press. Either counts only while the movie has no current row and no Film, or its current row names an unfinished intent of this airing: a Film that another writer or press added is never marked as added here. A later successful choice of the airing closes the earlier intents. The airing is checked (`press_superseded`, `airing_gone`) before the addition; a press that lands during it still supersedes the choice, and the added Film then stays until a later choice of it or «Убрать из каталога».

The undo of such a choice then removes the Film ([ADR 0311](../../adr/0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)) under the Discovery lease, unless another live airing answer chooses it or an owner «Лимб» assign holds its movie id (`other_answer`) or a removal condition applies (`refused` with `reasons`). `lease_held`, `storage_unavailable` and `changed` pass: a repeat of the same undo request removes it. A removal the press already recorded is not repeated, also after the Film is restored.

## `GET /api/airing-correction/films?q=`

The choice's title search: the [catalogue title search](catalog.md) (`q` of 2 to 100 characters), cut to the Films that can be chosen. It writes nothing. A Film is offered when it has a trusted TMDB **movie** id (a television work has none) and is not removed from the catalogue. One that is neither a Watchlist member of the served programme nor has a current movie admission has `adds: true`: the choice adds it first, and only then do the [ADR 0313](../../adr/0313-owner-adds-a-missing-film-from-a-limb-card.md) refusals apply (documentaries and concerts among them). A Film that needs no addition is chosen whatever its genre.

`200 {"contract": "airing-correction-films/1", "films": [{"filmId", "title", "originalTitle", "year", "adds"?}], "more"}`: at most 20 Films; a few search pages are read until 10 are found, and `more: true` means others may match. `400 invalid_query`; `503 unavailable` (or the search's own status and code).

## `POST /api/airing-correction/tmdb`

TMDB movies for the choice, asked for only by the owner's button «Искать в TMDB», body `{"query"}`, with the `Origin`, type and owner checks of the write route. It is a `POST` because it calls the provider ([ADR 0107](../../adr/0107-get-head-read-side-effect-boundary.md) lets no new `GET` do that unregistered). One `search/movie` request of the «Лимб» search (two when a typed year finds nothing), no television work, no D1 or R2 write beyond what that search already does. `200 {"contract": "airing-correction-tmdb/1", "movies": [{"tmdbId", "title", "originalTitle", "year"}], "more"}`, at most 20. `400 invalid_query`; `503 unavailable`.
