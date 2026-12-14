# Canonical Film search and detail: read-contract rollout (AIR-934, offline)

Status: **prepared, not authorized.** This page is the exact offline rollout for
[AIR-934](https://trello.com/c/NESBAkyX) (ADR 0243 decisions 5, 8 and 10, slices S5c and S6b).
It registers nothing, flips nothing and measures nothing. Merging it does not activate a route:
the Worker still does not import `src/film-search-reader.js` or `src/film-detail-route.js`.
Main ([AIR-935](https://trello.com/c/QjnkoWUB)) and Admin ([AIR-936](https://trello.com/c/JbaMmIU0))
stay dark until this card's serving acceptance, and they are not switched by any operation below.
[AIR-937](https://trello.com/c/s2M2l1FG) (programme, Watchlist and Finds title surfaces) is a
different consumer and is not a precondition or a side effect of this rollout.
[AIR-946](https://trello.com/c/HMHo39uc) is a cost objective on Catalog Enrichment repair wakes:
operation B does not wait for it and does not change it. Before B starts, one read of the
enrichment runner must show no in-flight repair wake; if one is in flight, B waits. That is
scheduling, not a dependency.

Prepared against `main` `3d013d675b96aa3e2f3fcb5322ed5427132539b4` (14 Dec 2026). The dated
proposal is [AIR-934 read rollout](../evidence/architecture/air-934-read-rollout-2026-12-14.md).
Live pins (schema version, authority generations, deployed Worker) are read on the day of a GO,
not from this page.

## What is already delivered

| Gate | Where it stands |
| --- | --- |
| Writer inventory, including unified admission, owner apply/revoke/conflict, both merge writers and localization | Closed permanent test `tests/film-search-writer-inventory.mjs`. Maintenance follows schema state only (`filmSearchIndexSchemaState`); there is no flag. This rollout does not reopen the inventory or repeat writer measurement |
| S4 zero parity and maintenance continuity | [AIR-877](https://trello.com/c/2VbBwzmE) Done. Freshness after that report is the inventory writers, not another parity pass. Repeat parity only if a later read shows real drift |
| Dark search reader | `src/film-search-reader.js`, `film-search/1`, `tests/film-search-reader.mjs` on the 0060 schema. `workBound` 200 and `setMax` 500 stay. No route emits a permalink |
| Dark detail contract | `src/film-detail-route.js`, `film-detail/1`, `tests/film-detail-route.mjs`. Legacy spellings, redirect, cycle, return query and the decision 5 status tables are proved offline. No consumer emits `/film/<film.id>` |
| R1 / R2 functional readiness | [AIR-899](https://trello.com/c/dBmAI1Jw) Done. R2 attempt 7 proved ordered parity for eight classes. Per-class driver, probe, hydration, empty-continuation and latency counters from that run were not retained and are **operation B** below. Do not repeat the export, the rebuild or the exhaustive oracle replay to recover them |

## Two operations, one rollout

The mechanisms differ, so they are separate owner GOs. Neither is granted by this page.
Main and Admin search stay on their current code. This plan does not authorize registration.

### Operation A — compatible registration (code deploy)

One reviewed commit after its own owner GO. It does **not** replace `catalogFilmRoute` with `filmDetailVerdict`. The numeric API the SPA already calls keeps its body.

**Dispatch.** `parseTypedFilmId` treats an all-digit segment as a Letterboxd id (`LID`). The live API does not. `CATALOG_FILM_TMDB` (`/^[1-9]\d{0,11}$/`) on `/api/catalog/film/<segment>` stays `catalogFilmRoute` (`src/worker.js`): JSON `status` of `found` / `absent` / `retired` / `conflict` / `unavailable`, and on `found` a `film.tmdbId` and `film.canonicalIdentity` of `tmdb:<digits>`. `ensureCatalogFilm` in `public/app.js` keeps requiring those three fields. A `film-detail/1` envelope on that URL is a failed deploy.

| Request | Handler | Body |
| --- | --- | --- |
| `GET /api/catalog/film/<digits>` matching `CATALOG_FILM_TMDB` | unchanged `catalogFilmRoute` | unchanged catalog JSON. Not a lid lookup |
| `GET /api/catalog/film/<typed>` where `parseFilmDetailSegment` yields `tmdb_movie`, `tmdb_tv` or `film` | new `filmDetailApi` over `filmDetailVerdict` | `film-detail/1`: `verdict`, `reason`, `apiStatus`, and on `found`/`redirected` the survivor `filmId`, `redirectedFrom`, `permalink`, `display`. No `film.tmdbId` requirement |
| `GET /api/catalog/search` | `filmSearchResponse` | `film-search/1`. No admission, enrichment, repair or external fetch |
| `GET`/`HEAD /film/<segment>` | same SPA shell asset as today | HTTP status from the document rules below. `return` is not read |

A bare numeric Letterboxd id is not added to `/api/catalog/film/<digits>`. On the document, `/film/<segment>` keeps today's order first: a programme or Watchlist member (`PublishedEpg.isMember`) is 200; a `tmdb_<n>` still consults `memberTmdbOwners` before the catalog. Only a segment that is **not** a member and **not** a `tmdb_<n>` programme alias, and that `parseFilmDetailSegment` accepts (`film:`, `tmdb_tv:`, or a lid that failed membership), takes `filmDetailVerdict` and `FILM_DETAIL_HTML_STATUS`. An unknown programme id that is also an absent lid stays 404. The document matcher widens past `^[A-Za-z0-9_-]{1,80}$`, which today drops a colon, so `/film/film:<id>` can reach the shell. The shell bytes stay the current asset.

**What the document shows for a non-member.** `resolveFilm` in `public/app.js` grows one branch, used only when the route id is `film:…`, `tmdb_tv:…` or a non-member lid. It fetches the typed API above and renders the existing film shell from `display` (`resolved` title, `title_conflict` with no elected title, `title_missing` with no invented title, `unavailable` as the typed shell). It does not call `ensureCatalogFilm`, does not read the programme grid, and does not start Main or Admin search. Held aggregate sections (AIR-649 / AIR-651) stay unwired. A programme film and a numeric TMDB permalink keep `resolveFilm` / `canonicalizeFilmUrl` exactly as they are, including `return`.

**Permalink field.** `canonicalFilmPermalink` may appear on a `found` verdict. That field is data. Grid, Admin, Events, programme and Watchlist must not emit `/film/<film.id>` in this commit. The ban is on those producers, not on the verdict.

**Files the registration commit touches.** `src/worker.js` (the three rows of the table and the widened document matcher), `public/app.js` (the one `resolveFilm` branch; `ensureCatalogFilm` unchanged), `tests/get-write-audit.mjs` (GET and HEAD samples for `/api/catalog/search`, `/api/catalog/film/<digits>`, `/api/catalog/film/tmdb_<n>`, `/api/catalog/film/film%3A…`, `/film/tmdb_<n>`, `/film/film%3A…`, with no write baseline), `tests/film-search-reader.mjs` and `tests/film-detail-route.mjs` (the dark "worker does not import" scans become assertions that the dispatcher is the one above), plus a route fixture that fails if the numeric API body is a `film-detail/1` envelope or if an all-digit API segment is resolved as a lid. [catalog](../reference/api/catalog.md) and [read side effects](../reference/api/read-side-effects.md) update in that same commit. No flag.

**Smoke, after that deploy only.** Actor: the Controller named in the GO. At most 12 GET/HEAD requests, 60 seconds wall, no POST, no retry, stop before the next request on any miss:

1. `GET /api/catalog/film/11` (the same movie id the TMDB status probe already uses). While the live verdict is `found`, the body has `status`, `film.tmdbId === "11"` and `film.canonicalIdentity === "tmdb:11"`. A `contract: film-detail/1` body stops the deploy.
2. `GET /api/catalog/film/tmdb_11`. Body is `film-detail/1`. If `verdict` is `found` or `redirected`, keep `filmId` for step 4. If it is not, stop; do not pick another id.
3. `GET /api/catalog/search?limit=1` with no `q` (one browse page). `contract` is `film-search/1`, `items.length <= 1`, and a held authority is `unavailable` at 503, not an empty 200.
4. `GET /film/<filmId from step 2>` and `HEAD` the same path. Status is `FILM_DETAIL_HTML_STATUS` for that verdict. The HTML is the SPA shell, not a redirect that drops `return`.
5. `GET /film/tmdb_11?return=%2F` and `HEAD /api/catalog/film/11`. Status and JSON match steps 1 and the current document rule; the `return` value is not rewritten.

Offline fixtures in the same commit prove the numeric-versus-lid split, the status tables, no D1 write and no `fetch(` on these handlers. Live pins (schema version, authority generation, deployed SHA) are read that day and written into the smoke note. They are not frozen here.

Rollback of A is a revert of that commit and a redeploy. Index rows and markers stay. There is no flag to clear.

### Operation B — bounded serving measurement (read)

Mandatory before Main and Admin (ADR 0243 decision 10, 14 Dec 2026 amendment). It is not R2 again.

**Path.** Production D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, through `createW2Adapter({readOnly:true})` and `createReadOnlyTraversalDb` (`scripts/film-search-r2-harness.mjs`). The accounting callback records `{sql, rows: results.length, meta}` per statement. Do not call `runShadowLifecycle`, `exportAll`, `runClass`, `drainSearch`, `traversalDbFromW2Adapter` or the oracle. No shadow database. One actor, one client, one statement in flight. `rows_written` on every provider meta is 0; a missing meta or a nonzero write stops before the next send.

**Inputs.** The eight class ids stay `QUERY_CLASSES` (digest `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b`): `exact_name`, `prefix_name`, `substring_rare`, `substring_dense`, `short_tokens`, `browse`, `alphabetical_text`, `watchlist_filter`. Attempt 7 did not keep the query strings. Before any page, five `SELECT`s, each `LIMIT 1`, return one normalized `term` and no title or film id: hottest `name` term, one `name` prefix of that term, the rarest `gram`, the hottest `gram`, one `token` shorter than three characters. Those five strings are the `q` values for the five text classes. `browse` and `watchlist_filter` send no `q`. A `SELECT` that returns no row stops B; it does not scan the catalog to invent a string.

**Pages.** `searchFilms` with `limit` 25, `workBound` 200, `setMax` 500. At most three pages per class: the first page, one follow of `next` when present, and one further follow only when the second page was empty and carried `next`. No class is drained. Browse is three pages, not the 619-page exhaustion of attempt 7.

**Budgets (stop before the next send).** 8 classes × 3 pages plus the 5 input statements. Proposed ceiling: 400 reader statements, 50 000 accounted result rows, 120 seconds wall, 10 seconds per provider call. The GO may lower these. They are runaway guards, not a product cap and not a latency gate. The harness defaults (5 000 pages per class, 50 000 pages, 50 million provider rows, 30 minutes) do not apply.

**What is recorded.** Per page: `work.plan` (`relevance`, `walk`, `set:…`), `work.driverRows` (raw driver rows the reader counted, including a set-plan source read), `work.empty`, whether `next` is present, `work.latencyMs`. Per-kind **row** counts are not in `work` (`rowsRead` is one total; `probeStatements` and `hydrationStatements` are statement counts). They come from the accounting log, classified by SQL text:

- driver: a `SELECT` whose `FROM` is `film_search_term` or `film_search_sort` and whose shape is one of the walk or set-source statements in `src/film-search-reader.js`
- probe: a statement the reader passes as `probeStatements` (name, sort, watchlist, meta probes)
- hydration: a statement passed as `hydrationStatements`

Any other statement stops the run instead of being folded into a bucket. Provider `rows_read` is recorded beside these counts and is not used as a substitute. Acceptance is those per-page figures plus the observation that a class's driver rows stay within the page and `workBound` / `setMax`, not a multiple of catalog size. W200 and setMax 500 stay. No ordered-parity replay.

Rollback of B: stop sending. Nothing was written.

## What this rollout refuses

A new flag, queue, authority, result cap or second title resolver. Substituting the verdict envelope for the numeric catalog API. A Main or Admin search switch in the same deploy as A. A repeat of S4 parity, of R2 export or rebuild, or of an exhaustive browse. A shadow database. Production sync, migration, backfill, model calls, Tasks or Access changes.

## Acceptance still outside this page

The registration commit, its CI, the operation A smoke and the operation B evidence, then review of those results. Owner or delegated technical readback. Only then may AIR-935 and AIR-936 start their own consumer GOs. Consuming surfaces emit no `/film/<film.id>` link before that deployed route proof.
