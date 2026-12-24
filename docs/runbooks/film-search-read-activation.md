# Canonical Film search and detail: read-contract rollout (AIR-934, offline)

Status: **rollout plan; the serving switches are separate owner decisions.** The registration (operation A) has been merged: the Worker registers `GET /api/catalog/search` and
`GET /api/catalog/film-id/<segment>` ([catalog API](../reference/api/catalog.md)). This page does not record serving acceptance and authorizes nothing by itself; live state and the
AIR-934 result are read on the day of a GO from the card and from [the AIR-934 evidence](../evidence/architecture/air-934-completion-2026-12-15.md), not from this page. It was the exact offline rollout for
[AIR-934](https://trello.com/c/NESBAkyX) (ADR 0243 decisions 5, 8 and 10, slices S5c and S6b).
As written it registers nothing, flips nothing and measures nothing; the sections below keep the original plan and its refusals.
Main ([AIR-935](https://trello.com/c/QjnkoWUB)) and Admin ([AIR-936](https://trello.com/c/JbaMmIU0))
stay dark until this card's serving acceptance, and they are not switched by any operation below.
[AIR-937](https://trello.com/c/s2M2l1FG) (programme, Watchlist and Finds title surfaces) is a
different consumer and is not a precondition or a side effect of this rollout.
[AIR-946](https://trello.com/c/HMHo39uc) is out of scope: this rollout does not read enrichment
state and does not wait on a repair wake.

Prepared against `main` `3d013d675b96aa3e2f3fcb5322ed5427132539b4` (14 Dec 2026). The dated
proposal is [AIR-934 read rollout](../evidence/architecture/air-934-read-rollout-2026-12-14.md).
Live pins (schema version, authority generations, deployed Worker) are read on the day of a GO,
not from this page.

## What is already delivered

| Gate | Where it stands |
| --- | --- |
| Writer inventory, including unified admission, owner apply/revoke/conflict, both merge writers and localization | Closed permanent test `tests/film-search-writer-inventory.mjs`. Maintenance follows schema state only (`filmSearchIndexSchemaState`); there is no flag. This rollout does not reopen the inventory or repeat writer measurement |
| S4 zero parity and maintenance continuity | [AIR-877](https://trello.com/c/2VbBwzmE) Done. Freshness after that report is the inventory writers, not another parity pass. Repeat parity only if a later read shows real drift |
| Dark search reader | `src/film-search-reader.js`, `film-search/1`, `tests/film-search-reader.mjs` on the 0060 schema. `workBound` 200 and `setMax` 500 stay. The reader's items carry `permalink: null` by design; a consumer derives the link from `film.id` |
| Dark detail contract | `src/film-detail-route.js`, `film-detail/1`, `tests/film-detail-route.mjs`. Legacy spellings, redirect, cycle, return query and the decision 5 status tables are proved offline. The Main consumer ([AIR-935](https://trello.com/c/QjnkoWUB)) is merged dark and emits the `film:` link only when its switch is on; Admin emits none |
| R1 / R2 functional readiness | [AIR-899](https://trello.com/c/dBmAI1Jw) Done. R2 attempt 7 proved ordered parity for eight classes. Per-class driver, probe, hydration, empty-continuation and latency counters from that run were not retained and are **operation B** below. Do not repeat the export, the rebuild or the exhaustive oracle replay to recover them |

## Two operations, one rollout

The mechanisms differ, so they are separate owner GOs. Neither is granted by this page.
Main and Admin search stay on their current code. This plan does not authorize registration.

**Main consumer ([AIR-935](https://trello.com/c/QjnkoWUB), retired switch [AIR-940](https://trello.com/c/vNY1z8kR)).** «Весь каталог» is ordinary Main search, shown on `/films` only since [AIR-1035](https://trello.com/c/Db80UEVv) (the home page has no scope switch). There is no `CatalogSearch.CONSUMER` constant. Catalog reads go to `GET /api/catalog/search`. Rollback of S10 is a full PR revert, not a constant flip.

**Admin consumer ([AIR-936](https://trello.com/c/JbaMmIU0), retired dual path [AIR-940](https://trello.com/c/vNY1z8kR)).** The Admin Film catalogue uses `GET /api/admin/film-search` and `GET /api/admin/film-id/<segment>` whenever no quality queue is chosen. There is no `ADMIN_CANONICAL_CONSUMER_ENABLED` constant and no `?search=canonical` dual path; a leftover bookmark is ignored. When that verdict is found or redirected, the Admin card then reads `GET /api/catalog/film-id/<film.id>?sections=watchlist,availability,personal,predictions` (AIR-649, the read of the Main film page) so scores, people and shows match `/film/film:<id>`. The `film:` spelling is not rewritten. A Film outside the published programme still has no title or metadata actions. A quality queue keeps the snapshot routes. Rollback of S10 is a full PR revert.

### Main consumer acceptance (AIR-935): what a flip does not prove

Everything below is for the day of a separate owner GO. This PR changes no data and activates nothing.

| Question | Where it stands |
| --- | --- |
| Which title does the consumer show? | The title the reader returns: `ReadModel.displayTitles`, i.e. owner evidence, then `resolveFilmTitle` with its **active** policy `film_russian_first/v1` (`filmTitlePolicyId(ACTIVE_FILM_TITLE_POLICY)`, echoed as `titleResolver.version`). The consumer renders it as-is; `title_conflict` is shown as a conflict and `title_missing` as the labelled original, never a guessed title |
| Is Russian-first active? | **Yes, as the Film selector.** `ACTIVE_FILM_TITLE_POLICY` is `FILM_TITLE_POLICY_RUSSIAN_FIRST` (`film_russian_first/v1`). Read, write, receipt, reconcile and index default to that constant. Main catalog search has no consumer constant. Stored projection and index rows of untouched Films stay on the previous unit until ordinary writers or a separately authorized bounded reconciliation converge them. ADR 0243 decision 2 makes Russian-first a prerequisite of the **product acceptance** of S7 |
| What activates Main? | Ordinary «Весь каталог» search, with no consumer constant. That does not change the title policy. Owner overrides already outrank the automatic tier (owner > reviewed > automatic) |
| Writer and index consistency | Name terms are rewritten by the owner write itself and by the writers of the inventory test (`tests/film-search-writer-inventory.mjs`); an index-only mismatch is a valid reconcile outcome. Consistency after a policy change is a reconcile and parity read under that slice's own GO |

Acceptance steps, each a separate owner decision: (1) the Film title selector is `film_russian_first/v1`; stored-row convergence stays separately gated; (2) a read-only check on the day that the deployed search and detail routes answer `film-search/1` and `film-detail/1` for a known Film; (3) the owner's look at the rendered «Весь каталог» surface on desktop and mobile; (4) [AIR-940](https://trello.com/c/vNY1z8kR) retired the temporary switches after S8/S9 acceptance.

### Operation A — compatible registration (code deploy)

> **AIR-649 (retired route):** this operation is a historical plan. `GET /api/catalog/film/<digits>` and `catalogFilmRoute`, named below, no longer exist; the film page reads `GET /api/catalog/film-id/<segment>` and the smoke no longer asks the numeric route.

One reviewed commit after its own owner GO. It does **not** replace `catalogFilmRoute` with `filmDetailVerdict`. The numeric API the SPA already calls keeps its body and its optional context.

**Two URLs, one identity read.** `parseTypedFilmId` treats an all-digit segment as a Letterboxd id. `GET /api/catalog/film/<digits>` matching `CATALOG_FILM_TMDB` stays `catalogFilmRoute`: JSON `status`, and on `found` `film.tmdbId` and `film.canonicalIdentity` of `tmdb:<digits>`, plus the optional programme, Watchlist, metadata and prediction context that route already returns. `ensureCatalogFilm` keeps requiring those three fields. A `film-detail/1` body on that URL is a failed deploy. An all-digit Letterboxd id is never requested there.

The typed API is a new path, `GET /api/catalog/film-id/<segment>`. The segment is decoded once by `parseFilmDetailSegment` and passed to `filmDetailVerdict` (`resolveFilmIdentity`, not a second resolver). Accepted schemes are `tmdb_movie`, `tmdb_tv`, `film` and `letterboxd_lid`, including an all-digit lid. The body is `film-detail/1`: `verdict`, `reason`, `apiStatus`, and on `found` or `redirected` the survivor `filmId`, `redirectedFrom`, `permalink` and `display`. Sections beyond the title use the existing display, metadata and credits seams for that `filmId`. A seam that cannot answer is a typed `unavailable` section on the same identity. The page is not a title-only shell described as full detail, and it does not call the held aggregate.

| Request | Handler |
| --- | --- |
| `GET /api/catalog/film/<digits>` | unchanged `catalogFilmRoute` |
| `GET /api/catalog/film-id/<segment>` | `filmDetailVerdict` for every accepted spelling, lids included |
| `GET /api/catalog/search` | `filmSearchResponse` |
| `GET`/`HEAD /film/<segment>` | the current SPA shell. HTTP status is `FILM_DETAIL_HTML_STATUS` of `filmDetailVerdict` whenever the segment parses. `return` is not read and is not rewritten |

**Document status.** ADR 0243 decision 5: the canonical identity verdict decides status, not membership of a published document. `filmDocumentStatus` stops using `isMember` and `memberTmdbOwners` as the HTTP decision for a segment `parseFilmDetailSegment` accepts. Two published programme rows for one TMDB id stay a data-health observation. They are not HTTP 409. A held or closed authority is HTML 200 (`unavailable`), because absence is not proven. The legacy numeric API keeps its own status vocabulary and its optional context. Programme rendering and `canonicalizeFilmUrl` / `return` stay for a route the programme already owns.

The expected old-versus-new divergences are the six rows already named in the [AIR-879 fixture](../evidence/architecture/air-879-s6-detail-route-2026-12-08.md): `member-no-canonical` (old 200, new `absent` 404), `multiple-owners` (old 409, new `found` 200), `nonmember-lid` (old 404, new `found` 200), `canonical-film-spelling` (old 404, new `found` 200), `canonical-tv-spelling` (old 404, new `found` 200), `closed-nonmember-lid` (old 404, new `unavailable` 200). The registration fixture asserts that set and no other divergence. The document matcher widens past `^[A-Za-z0-9_-]{1,80}$` so a colon reaches the shell. The shell bytes stay the current asset.

**SPA.** `resolveFilm` fetches `/api/catalog/film-id/` plus the encoded segment when the route is a typed id or a lid, including a numeric lid. When that `film-detail/1` verdict carries exactly one trusted movie TMDB claim, the same `ensureCatalogFilm` overlay as a `tmdb_<n>` permalink runs against `/api/catalog/film/<digits>` so ratings, prediction, people, similar, EPG and the live sidebar match. A numeric TMDB permalink (`tmdb_<n>` opened as the catalog page the SPA already knows) still uses `ensureCatalogFilm` against `/api/catalog/film/<digits>`. The canonical `film:` spelling is not rewritten to `tmdb_`. Grid search is unchanged.

**Permalink field.** `canonicalFilmPermalink` may appear on a `found` verdict. Grid, Admin, Events, programme and Watchlist do not emit `/film/<film.id>` in this commit.

**Bundle.** `scripts/bundle-scope.mjs` gains two leaves, `FilmSearchReader` and `FilmDetailRoute`, on the same `scopedImports` pattern as `FilmSearchIndex`. `build.mjs` concatenates them into `dist/server/index.js` where `src/worker.js` can call them. A test fails if the built worker lacks those leaves or if `public/app.js` requests a lid on `/api/catalog/film/<digits>`.

**Fixtures in that commit.** Numeric TMDB `11` keeps the catalog JSON. All-digit lid `12345678` (distinct from a movie that uses the same digits on `/api/catalog/film/12345678`) is requested only on `/api/catalog/film-id/12345678` and `/film/12345678`. A lid-only Film and a redirect id assert one survivor and `FILM_DETAIL_HTML_STATUS`. `tests/get-write-audit.mjs` gains GET and HEAD samples for `/api/catalog/search`, `/api/catalog/film/11`, `/api/catalog/film-id/tmdb_11`, `/api/catalog/film-id/0000000a` and `/film/film%3A…`, with no write baseline. The dark "worker does not import" scans in `tests/film-search-reader.mjs` and `tests/film-detail-route.mjs` become assertions of this dispatcher. [catalog](../reference/api/catalog.md) and [read side effects](../reference/api/read-side-effects.md) update in the same commit. No flag. No Main or Admin cutover.

**Smoke, after that deploy only.** Actor: the Controller named in the GO. At most 12 GET/HEAD requests, 60 seconds wall, no POST, no retry, stop before the next request on any miss:

1. `GET /api/catalog/film/11` was retired with its route (AIR-649). Do not send it.
2. `GET /api/catalog/film-id/tmdb_11`. Body is `film-detail/1`. If `verdict` is `found` or `redirected`, keep `filmId`. Otherwise stop. Do not pick another id.
3. `GET /api/catalog/search?limit=1` with no `q`. Contract `film-search/1`, at most one item. A held authority is HTTP 503, not an empty 200.
4. `GET` and `HEAD /film/<filmId from step 2>`. Status is `FILM_DETAIL_HTML_STATUS`. The body is the SPA shell. `return` is not stripped.
5. `GET /film/tmdb_11?return=%2F`. The query is still present. Status follows the verdict, not `memberTmdbOwners`.

Offline fixtures prove the rest (numeric lid, lid-only, redirect, no D1 write, no outbound `fetch`). Live pins are read that day. They are not frozen here.

Rollback of A is a revert of that commit and a redeploy. Index rows and markers stay. There is no flag to clear.

### Operation B — bounded serving measurement (read)

Mandatory before Main and Admin (ADR 0243 decision 10, 14 Dec 2026 amendment). It is not R2 again.

**Path.** Production D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, through `createW2Adapter({readOnly:true})` and `createReadOnlyTraversalDb`. The budget object is `createBudget` with the caps below, and every response passes `recordProviderMeta` before the next send. Do not call `runShadowLifecycle`, `exportAll`, `runClass`, `drainSearch`, `traversalDbFromW2Adapter` or the oracle. No shadow. One actor, one client, one statement in flight. `rows_written` must be 0. A missing meta stops before the next send.

**Budgets.** These latch in `createBudget` / `recordProviderMeta`. They are not a product cap. Crossing one is reported as STOP after the response that crossed it. The provider does not enforce them.

| Counter | Ceiling |
| --- | --- |
| `rowsReadProviderTotal` (`meta.rows_read`, not `results.length`) | 50 000. No automatic expansion |
| sends, including input samples, plans, schema, authority and title reads | 400 |
| wall | 120 seconds |
| one provider call | 10 seconds |

`results.length` is recorded and is not the billable counter. A `COUNT` that scans an index and returns one row still charges `meta.rows_read`. The harness defaults (5 000 pages per class, 50 million provider rows, 30 minutes) do not apply. If a class cannot finish inside the ceiling, the evidence says incomplete and stops. There is no retry and no second budget.

**Inputs, all charged.** No global hottest or rarest aggregate. The completed invocation on `19b0d139` used one `LIMIT 8` posting read per kind. The offline corrective envelope, not authorized for another production read, seeks the next distinct term: one indexed `LIMIT 1` for `term >= 'a' AND term < 'b'`, then `term > ? AND term < 'b'`, at most eight terms per kind. For each returned term, `SELECT COUNT(*) FROM (SELECT 1 FROM film_search_term WHERE kind=? AND term=? LIMIT 501)`. That count stops at 501, so a dense term is "more than 500" without a full posting list. The input ceiling is 16 statements per kind (eight seeks and eight counts) and 48 across the three kinds. A short-token class may take its third page only when the second page carried `next` and neither earlier page showed the token phase. Otherwise the third page follows the existing rule: only when the second page was empty and carried `next`. Browse stays three pages. The eight classes of `QUERY_CLASSES` (digest `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b`) map as follows. The first page must show the plan named here, except `short_tokens`: that class is complete when any page it actually takes shows the token phase. If the sample has no term for a class, that class is incomplete. The range is not widened.

| Class | Input | Plan the first page must show |
| --- | --- | --- |
| `exact_name` | one `name` term whose bounded count is 1..500 | relevance, exact phase |
| `prefix_name` | the first two characters of that name | relevance, prefix phase |
| `alphabetical_text` | the same two characters | `walk` or `set:` with the text constraint |
| `substring_rare` | the `gram` with the smallest count in 1..500 | relevance, gram phase |
| `substring_dense` | a `gram` whose bounded count is 501 | relevance, gram phase. No such gram in the eight: incomplete |
| `short_tokens` | a `token` shorter than three characters from the token sample | relevance, token phase on one of the pages taken below |
| `browse` | no `q` | `walk` on `film_search_sort` |
| `watchlist_filter` | no `q`, `watchlist=true` | `set:watchlist` or a walk. The set source may be `watchlist_film` |

**Pages.** `limit` 25, `workBound` 200, `setMax` 500. At most three pages per class. The third page is taken only when the second was empty and carried `next`. `short_tokens` also takes that third page when the second carried `next` and neither earlier page showed the token phase. Once a token witness is already present, `short_tokens` follows the empty-second-page rule. An empty continuation that still carries `next` is recorded; it is not by itself a failed product. Browse is three pages.

**Completion of the two missing classes, still not a GO.** `node scripts/film-search-serving-harness.mjs complete --confirm-go` measures only `substring_dense` and `short_tokens`. It does not repeat the six classes retained from `78fcd6d4`. The sample window is `n` inclusive through `z` (`term >= 'n' AND term < '{'`), at most 16 sends for the gram and 28 for the token. A gram is kept at the first bounded count of 501. A short token is kept only when the exact-name count plus the prefix count, bounded by `term + U+10FFFF`, is at most 49, and a token posting names a Film outside those names. The selector reason (`no_sample` or `budget`) and its send count stay on the class. The receipt records selected, counts, sends and reason. It does not record the term or a Film id, including when the run stops after a partial selection. The same 50 000 / 400 / 120 s / 10 s ceilings apply. A later receipt is linked to this runbook and to the invocation note; the pair is not serving acceptance.

**Dense shortlist, still not a GO.** The `n`–`z` scan spent 16 sends without a gram of count 501. `dense --confirm-go` does not repeat that scan, `short_tokens`, or the six retained classes. It counts an explicit list of seven trigrams, three statements each and at most 21 sends: the bounded gram count, the exact-name count and the prefix count. A trigram is kept when the gram count is 501 and the exact-name count plus the prefix count is at most 24, so a 25-item page still has room for the gram phase inside W=200. The first page must show that gram witness. A prefix-dominated trigram, 25 or more name rows, is not kept. The receipt keeps the shortlist length, the counts and the reason. It does not keep the trigram. The 17 764 provider rows on the earlier negative name-competitor probe are harness input selection: that statement follows the term primary key. The product reader already probes names through `film_search_term_by_film`. This change adds no index.

Before any separately authorized `dense --confirm-go`, record the live schema version, the film-search authority and serving pins, the work-bound contract, and proof that the natural window is clear of EPG and migration writers. If any of those is unavailable, do not run the command. The completion receipt did not record those live pins. A later dense witness is one class. It does not by itself make the eight classes accepted together. Compare a new receipt with `78fcd6d4` and the completion receipt only on facts those receipts and git actually retain. A missing pin is not verified compatibility. If equivalence cannot be shown from those facts, the acceptance decision stays with the Controller and the owner.

**Accounting, once each.** The reader labels the walk and the set-source fetch as `probeStatements`, and `work.driverRows` counts rows visited, which can exceed the rows returned. The log therefore keeps both, and does not add them. Every statement falls in one bucket:

- `control`: `sqlite_master` schema reads and the Film/Person authority reads
- `selectivity`: the range samples, the `LIMIT 501` counts, and the reader's `selectivityStatements`
- `driver-returned`: result rows of the walk or set-source `SELECT`, including a `watchlist_film` set source
- `probe`: the reader's other `probeStatements` (name, sort, meta), not the driver fetch
- `title-hydration`: `hydrationStatements` and the `displayTitles` reads

Statement counts in those buckets, plus the input statements, equal the sends. `work.rowsRead` is the logical total of returned rows inside `searchFilms` and is reconciled to `driver-returned` plus `probe` plus `title-hydration` plus `control` and `selectivity` that ran inside the reader. Provider `meta.rows_read` is a separate column. An SQL text that matches no bucket stops the run. The shapes are listed in the evidence note from the reader source before any production send, and `EXPLAIN QUERY PLAN` for those shapes is an offline fixture, not a production call.

W200 and setMax 500 stay. No ordered-parity replay.

Rollback of B: stop sending. Nothing was written.

## What this rollout refuses

A new flag, queue, authority, result cap or second title resolver. Substituting the verdict envelope for the numeric catalog API. A Main or Admin search switch in the same deploy as A. A repeat of S4 parity, of R2 export or rebuild, or of an exhaustive browse. A shadow database. Production sync, migration, backfill, model calls, Tasks or Access changes.

## Acceptance still outside this page

The registration commit, its CI, the operation A smoke and the operation B evidence, then review of those results. Owner or delegated technical readback. Only then may AIR-935 and AIR-936 start their own consumer GOs. Consuming surfaces emit no `/film/<film.id>` link before that deployed route proof.
