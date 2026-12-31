# Admin Film/Person read contract

**Role:** maintained contract for the owner admin shell: the read model, the queue rules and the design constraints behind the pure query library, the `/admin` page and the live read API `GET /api/admin/*` ([route contract](../api/admin.md)). It records what the source can answer and what the admin page must not invent; the stages that built it were [AIR-123](https://trello.com/c/uatDiouD), [AIR-52](https://trello.com/c/siWtiRcm) and [AIR-124](https://trello.com/c/Xotv4r2f). The read paths were checked against source on GitHub `main` `8596d2f` (24 October 2026). Authority and access statements follow [ADR 0002](../../adr/0002-cloudflare-worker-r2-authority.md) and [ADR 0004](../../adr/0004-mcp-access-boundary.md), recorded in `d4c50e3`. This audit did **not** call production, list R2, or open a GET that can write.

Related work: [AIR-122](https://trello.com/c/MouyDTjX), [AIR-69](https://trello.com/c/FlcWZX7W), [Film/Person contract](film-person.md), [D1 schema](../data/d1-schema.md). The person-name confirmation is the separate POST in the [route contract](../api/admin.md#person-name-confirmation-post-apiadminpeopleidname-review). [AIR-53](https://trello.com/c/gkuy1awG) and [AIR-65](https://trello.com/c/MKb4JMXi) stay writers outside this read model.

## Access

The site is personal. Cloudflare Access Zero Trust is the only authentication boundary, and its policy already admits the owner. `/admin` does not get a second login, an owner-role middleware, or an anonymous exception.

- Keep the existing Access application in front of the Worker hostname. Do not add an Access bypass, a service token for the browser, or a public `/admin` route.
- A static `/admin` page is covered by that same application. Shipping the page does not by itself authorize a new API.
- `/mcp` stays the separate Access application `IPTV MCP` from [ADR 0004](../../adr/0004-mcp-access-boundary.md). Admin search must not call MCP write tools (`epg_sync_start`, `epg_sync_step`, `prediction_batch_start`, `prediction_batch_hold`, `prediction_batch_submit`, `prediction_heartbeat`, `prediction_complete`).
- Do not put an admin token, a Letterboxd URL, or an R2 key in the page or in fixtures.

## What can be read without a model or a recompute

`filmView` and `personView` in `src/domain/film-person.js` are pure. Given facts the caller already loaded, they return the fields below. They do not fetch TMDB, score a candidate, or call a model. `readLifecycle` in `src/domain/film-person-reader.js` only projects records the caller already placed in memory.

A Film projection can already expose:

| Field | Source on the projection | Not included |
| --- | --- | --- |
| `id` (`film:…`), `canonicalIdentity` (`tmdb:<id>` or null) | Derived from Letterboxd id, trusted TMDB id, or a conflict id | Storage id (`lid`, `tmdb_<id>`) is separate; the reader keeps it as `storedId` on the lifecycle body |
| `externalIds[]` | `scheme`, `value`, `trusted`, `conflicting`, `provenance` | A trusted TMDB id is set only when identity is `resolved` and there is a single id |
| `aliases[]` | `kind: title`, `value`, `provenance.source` (`letterboxd`, `epg`, and later merges). The admin reader also merges the aliases of the stored owner review. Owner and `previousPreferred` provenance wins when the same text is already on the record | Alias text is not a reviewed title |
| `originalTitle`, `epgTitle` | Facts already on the record | |
| `localization` | `status` `missing` / `provisional` / `reviewed`, `value`, dimension envelope | The envelope is not the full title dictionary |
| `localizationConflicts[]` | Held automatic overwrites | |
| `identity` | `unresolved` / `resolving` / `resolved` / `ambiguous` / `rejected` plus `provenance`, `nextAction`, errors, `retryAt` | An accepted score is not itself `resolved` |
| `metadata` | `missing` / `fetching` / `partial` / `fresh` / `stale` / `failed` | Synopsis, year, runtime, and genres stay on the raw programme/metadata record, not inside the status envelope |
| `fingerprint`, `prediction` | `missing` / `generating` / `current` / `stale` / `failed` | The fingerprint and prediction payloads stay in `enrichment/films/<id>/` |
| `predictionHistory` | Only if the caller passed the stored history | |
| `redirects` | Empty on a fresh `filmView`; filled when `linkFilms` already ran | |
| `availability` | Only after `attachAvailability` | Shows are not part of `filmView` itself |

`displayReady`, `catalogReady`, and `predictionReady` are derived booleans. They are not stored statuses.

A Person projection can already expose `id` (`person:<role id>`), `roleId`, `original`, `aliases` (`kind: name` from Letterboxd, the dictionary, or the Wikidata cache), `externalIds` (`scheme: letterboxd-role`), `localization`, and an identity whose provenance says `dedupe: deferred`. The same human under two role ids is two Person records. There is no stored duplicate cluster to read.

`createCanonicalRepository` can `readFilm` and `readPerson` by id from a caller-supplied database. That row adds credits, a watchlist flag, metadata columns (`year`, `runtime`, `synopsis`, `poster`, `genres`, `r2Key`, `contentSha256`), and redirect resolution. The Worker bundle does not import this module. Production has no D1 read path. `migrations/0001_schema_v1.sql` is frozen and has no alias-value index: `film_alias` is keyed by `(film_id, kind, value)`, so a value search would scan the table. Do not plan admin search as SQL against that schema.

Quality is not a stored queue. These classes are filters over the projection the caller already has:

| Queue code | Rule on the supplied projection |
| --- | --- |
| `localization-missing` | `localization.status === 'missing'` (a Russian original of a Russian or Soviet Film, or of one with no recorded country, is `original`, not `missing`: [rule](../api/admin.md#all-catalogue-queues)) |
| `localization-provisional` | `localization.status === 'provisional'` |
| `localization-conflict` | `localizationConflicts.length > 0` |
| `identity-unresolved` | `identity.status === 'unresolved'` |
| `identity-ambiguous` | `identity.status === 'ambiguous'` |
| `identity-rejected` | `identity.status === 'rejected'` |
| `metadata-missing` | `metadata.status === 'missing'` |
| `metadata-stale` | `metadata.status === 'stale'` |
| `metadata-failed` | `metadata.status === 'failed'` |
| `fingerprint-not-current` | Film only, `fingerprint.status !== 'current'` |
| `prediction-not-current` | Film only, `prediction.status !== 'current'` |
| `external-id-conflict` | Any `externalIds[]` item with `conflicting: true` |

Person queues stop at localization and external-id conflict. Do not add a dedupe queue. `identity.status === 'resolving'` is not a quality defect by itself.

## Authority, projections, and snapshot consistency

Authority is per domain, as [authority per domain](../../architecture/persistence-and-migration.md#authority-per-domain) records. Canonical Film/Person is D1-authoritative while its marker is `open`, so the admin dictionaries come from the canonical catalog reader; a marker that is not readable fails closed. [ADR 0002](../../adr/0002-cloudflare-worker-r2-authority.md) is the original R2 decision; the later per-domain ADRs in the [ADR register](../../adr/README.md) move authority for those domains. The lifecycle sidecar is not an authority.

| Object | Role | Consistency |
| --- | --- | --- |
| `programme.json` | Published programme the public UI reads | Replaced at EPG commit together with the generation copies of `discovery-latest.json` and `discovered-films.json` |
| `epg/published-generation.json` | Pointer to that generation | A new pointer does not prove the scored resolver finished that generation |
| `watchlist.json` | Watchlist films without shows | `GET /api/watchlist` may **return** programme films when `updatedAt` differs; it does not write that substitution back |
| `film_dimension`, `person_dimension` (D1) | Provisional titles and Person names | Outside the EPG generation. The former R2 mirrors `titles.json` and `people.json` are not read ([AIR-819](https://trello.com/c/yIs9S6AZ)) |
| `film_metadata` (D1) | Canonical Film metadata | The R2 mirror `metadata.json` is not read |
| `epg/discovery-latest.json`, `epg/discovery-resolution.json` | Observation ledger and decisions | Hot path of the resolver AIR-69 is watching. Not an admin catalog |
| `epg/discovered-films.json` | Verified discovered catalog | Generation-pinned shows. Still not a search index |
| `epg/resolver-lease.json`, `epg/resolver-continuation.json` | In-flight resolver coordination | Do not read these on an admin page load |
| `enrichment/films/<id>/fingerprint.json`, `predictions.json` | Per-film prediction state | Point reads exist for diagnostics. Listing the prefix is a scan |
| The D1-derived view index, `enrichment/prediction-queue.json` | Dashboard and queue projections | Not Film identity |
| Lifecycle `*.lifecycle.json` sidecars | Computed by `readLifecycle` | Forbidden from replacing `discovery-latest` or predictions. Nothing in the Worker writes them on a GET |
| D1 `film` / `person` tables | Offline and future migration | Empty of production authority until a separate cutover |

An Admin answer is composed from the owning facts at request time and names no pin: there is no Admin snapshot or projection ([ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md); the programme snapshot and its pin were removed in slice S9, AIR-1032). The published generation of [ADR 0008](../../adr/0008-atomic-epg-publication.md) still names which members are in the programme. [ADR 0007](../../adr/0007-persistent-discovery-evidence.md) keeps the resolution ledger as candidate evidence, not canonical Film. An unresolved observation is not a Film row.

## GET side effects and safe reads

The authoritative inventory is [GET and HEAD read side effects](../api/read-side-effects.md), checked by `tests/get-write-audit.mjs` against R2 and D1 in eight scenarios ([ADR 0107](../../adr/0107-get-head-read-side-effect-boundary.md), Accepted; [ADR 0108](../../adr/0108-epg-mirror-reconciliation-writer.md)). Programme, watchlist, catalog availability and Admin reads of the published generation are query-only; they do not repair R2 compatibility mirrors. The remaining writer named by `tests/get-side-effects.mjs` is:

No GET route writes storage since [AIR-416](https://trello.com/c/f7FX4Elk): `GET /api/events` reads the journal page and no longer delivers a stop event (the Predictions writer does, on `prediction_batch_start`).

`GET /api/enrichment/status` and `GET /api/enrichment/runs` no longer write ([AIR-415](https://trello.com/c/NHyIKM6z)). MCP `enrichment_status` is the same body as status.

These GETs do not write, and they still are not an admin query:

- `GET /api/catalog/available` loads the pinned programme, the catalog, the watchlist, the view index, the profile and the metadata cache, and derives the available catalog-only films in memory ([contract](../api/catalog.md)); it is a bounded read of fixed keys, not a search.
- `GET /api/enrichment/view` overlays the compiled ratings seed in memory and does not persist it. It is the UI projection, too coarse for Admin search.
- `GET /api/programme` and `GET /api/watchlist` load a few known keys and localize in memory. Safe to read, too coarse for quality queues, and they return the public catalogue shape rather than `filmView`.
- `GET /api/status`, `GET /api/integrations/tmdb/status`, `GET /api/ui/filter-presets`, `GET /api/enrichment/schema`, `GET /api/enrichment/profile`, `GET /api/enrichment/runner`, `GET /api/enrichment/queue/status`, `GET /api/enrichment/footer/status`, `GET /api/enrichment/pipeline/status`, `GET /api/enrichment/discovery/status`, `GET /api/enrichment/moods/diagnostics`, and the frozen diagnostic snapshot/accuracy GETs are status reads. They do not search Film or Person.
- `GET /api/started` lists the entire `started/` prefix. It does not write, and it is not bounded by a cursor. Do not copy that pattern.
- `GET /api/enrichment/diagnostics/export` does not write. `group=global` reads a fixed key list that includes `programme.json` and `epg/discovered-films.json`. `group=films` lists `enrichment/films/` 24 keys at a time; while D1 serves the prediction domain it skips the retired mutable copies (`<id>/fingerprint.json`, `<id>/predictions.json`), so a page holds only immutable versions and bodies and may hold fewer than 24 records, even none, with a `nextCursor` (AIR-893). `group=runs` answers from the D1 run records, newest first, 24 per page, with a row cursor; the R2 `enrichment/runs/` copies are not served. `group=predictions` answers the current relational film predictions from D1 (`film_prediction_*`, ADR 0245): one record per Film that has a pointer, in `film_id` order, 24 per page with the last `film_id` as the cursor; each holds the pointer state, the current version with its payload and assessment (none for a `conflict` pointer) and the current fingerprint with its features. Removed Films are left out. A local stand-in whose prediction domain is not D1 lists the R2 objects for `films` and `runs` and no predictions. A listing of `enrichment/films/` is a prefix scan, not a search index. Admin search must not use it.
- MCP reads that stay off the write tools: `probe_read`, `epg_status`, `epg_pipeline_status`, `enrichment_schema`, `enrichment_profile`, `enrichment_runner`, `enrichment_queue`, `prediction_queue_overview`, `prediction_film_diagnostics` (one stored film id), `prediction_pending` (one page of queue ids, limit 1–20). None of them is a Film/Person text search. `prediction_pending` is the pagination shape to copy: a pinned snapshot, an opaque cursor, and no storage list.

The live admin route is `GET /api/admin/*` ([contract](../api/admin.md)). Its reads are [live reads](#live-reads-of-owning-facts-accepted-target-adr-0273). There is still no in-Worker call to `readLifecycle`.

## Search without a full R2 scan

`env.BUCKET.list` without a tight prefix walks the bucket. Admin must not do that, and must not list `enrichment/films/`, `events/items/`, or `started/` to build a catalogue.

What is already one object, not a scan:

- `programme.json` holds the films and embedded directors/actors the public UI searches in the browser.
- `watchlist.json` is a single object.
- The titles, Person names and Film metadata are bounded D1 SELECTs of the ids the snapshot names.

What is not safe to project on every admin open:

- `readLifecycle` walks programme films, discovered films, and **every** resolution entry. The resolution ledger is the resolver's working set. Loading it per keystroke also reads the object [AIR-69](https://trello.com/c/FlcWZX7W) is observing. Do not put that walk on a request path during AIR-69.
- A D1 `LIKE` or scan of `film_alias` is unavailable: the table is not in production, and the frozen schema cannot serve "alias contains text" without a new migration.

The bounded design is:

1. The pure library (`src/domain/admin-query.js`) classifies and filters arrays the caller already holds. No I/O.
2. The `/admin` page holds no data of its own: it reads the live route with the owner's browser session and shows what the route returns.
3. The live route reads owning D1 facts by bounded batches and keyset cursors. It does not list the bucket and holds nothing between requests.
4. Quality rows that exist only on the discovery ledger (an unresolved observation with no programme film) need a **generation-scoped index object written at EPG publish**, not a GET. That writer is a separate change and is not part of the live route.

## What is live and what is not

| Work | State |
| --- | --- |
| Pure query library | Storage-neutral queue predicates, counts and the queue-scoped text match; bundled into the Worker as the `AdminQuery` namespace and not into the page |
| `/admin/films` and `/admin/people` pages | Live client over the canonical Film and Person search and detail routes with the owner's Access session; search and record in the URL, cursors in memory; «Фильмы» also reads the one queue `localization-missing` over all catalogue, «Люди» no queue ([page](../api/admin.md#the-page)) |
| Fingerprint and prediction queues | Not served by the route (`queue_unavailable`): that state is under `enrichment/`, which the queue read does not load. A later card decides whether a bounded read of the view index or a publish-time index serves them |
| Letterboxd archive preview (deleted by AIR-1081; historical row) | Programme members are `published_epg_member` of the current run and a member's TMDB link is its Film's claim; the run's programme document supplies only the title inputs ([AIR-1031](https://trello.com/c/vSrTTnNw), [route contract](../api/admin.md#letterboxd-archive-preview-post-apiadminletterboxd-archivepreview)). Matcher rules and the no-write preview are unchanged |
| Point read of one prediction via MCP `prediction_film_diagnostics` | Prediction diagnosis only. Not a catalog search |
| Limb inventory of stuck and waiting films | Live, read-only: `GET /api/admin/limbo` reads the live Film records of the published programme (no snapshot, no list pin, keyset cursor; [AIR-1030](https://trello.com/c/P6ww8exa)) plus the computed prediction facts and evaluates the [data health model](data-health.md#limb-inventory) ([route contract](../api/admin.md#limb-inventory)). Films and unresolved EPG observations (from the Discovery observation index, whose coverage is declared partial: only observations that already have a decision); no Letterboxd candidates |
| Unverified Letterboxd candidates across all archives, and a ledger-wide view of observations without a decision | Live, read-only: `GET /api/admin/identity-work` ([contract](identity-work-inventory.md), [ADR 0170](../../adr/0170-unified-identity-work-inventory.md)). Candidates are paged one archive per request from the derived registry plus one bounded listing; counts are labelled registry estimates and enumeration, counts and page are reported separately, never as one coverage word. Observations are the Limb reader's, still declared partial. No list pin: its film, observation and Diary lanes are paged by age and key. Without a readable observation index the lanes report unavailable, never none; nothing here writes |
| D1 `readFilm` / `readPerson` as the admin source | The admin reads dictionaries through the canonical catalog reader while the Film/Person marker is `open`; it never reads the frozen `titles.json` / `people.json` |
| Reviewed-name write ([AIR-54](https://trello.com/c/yKtj1ahy)) | Removed with the Admin snapshot (ADR 0273 slice S9): the name command bound to the programme record, including `effect: add_alias` and `effect: promote`, is refused with `409 name_review_snapshot_retired`. Reviews already stored stay as data. Names are edited on the canonical Person ([route](../api/admin.md#person-name-confirmation-post-apiadminpeopleidname-review)) |
| Reviewed-title write ([AIR-53](https://trello.com/c/gkuy1awG)) | Live as [`POST /api/admin/films/<storedId>/title-review`](../api/admin.md#film-title-review-post-apiadminfilmsstoredidtitle-review). `effect: add_alias` stores one alias and does not replace the preferred title. `effect: promote`, and a command that omits `effect`, review the preferred title. Either way the route writes one `films` entry of `admin/owner-reviews.json` and copies `people`. The catalogue GET stays a read |

## Query library contract

`src/domain/admin-query.js` is pure: it takes records and returns rows or counts, and imports only the shared title folding. `build.mjs` adds it to the Worker script as the `AdminQuery` namespace (`scopedImports` in `scripts/bundle-scope.mjs`). Paging, search over a whole record set, record lookup and the SHA-256 cursor served only the programme snapshot and were removed with it (AIR-1032); catalogue search is [`film-search` and `person-search`](../api/admin.md#routes).

```text
filmQueueCounts(records) / personQueueCounts(records) -> {<queue>: number} | { error: 'invalid_records' }
filmQueueMatches(records, queue, query?) / personQueueMatches(records, queue, query?) -> records of the queue, in the order given
queryHasText(query) -> boolean
```

- `personQueue*` knows only `localization-missing`, `localization-provisional`, `localization-conflict` and `external-id-conflict`; the Film codes are the table above. An unknown code or a non-array matches nothing.
- With a query, every token must match the preferred title or name, the original, an alias or an external id value. Folding strips Latin diacritics, maps `ё` to `е`, folds case and turns other punctuation into spaces. A query that folds to nothing matches nothing. Synopsis is not searched.
- A matched row carries `collision: true` when another row of the same result has the same folded preferred title. It is not the identity collision of [ADR 0009](../../adr/0009-canonical-film-person-identity.md) and authorizes no linking.

## Fixture shell, the superseded boundary

This section records the stage in which the page ran on a synthetic fixture module and was forbidden to call any API. The live client replaced that module (`src/admin/fixtures.js` no longer exists), so the rules below are history, kept because they explain why the page was built the way it was; the current page is described in [the route contract](../api/admin.md#the-page). While it applied, the shell was a local `/admin` page. Its only data import is a fixture module that calls the AIR-123 functions. The production bundle of that page must not call `fetch`, must not reference `/api/`, and must not read `programme.json`.

The fixture is synthetic. Do not paste a production watchlist, a private snapshot, or the AIR-86 cohort. Include at least:

- one Film with `localization.status: 'reviewed'` and a second title alias;
- one Film with `localization.status: 'provisional'`;
- one Film with `identity.status: 'ambiguous'` and `external-id-conflict`;
- one Person with an original name and an alias;
- a query that matches nothing;
- two Films that collide on the folded preferred title;
- an adapter-level error state the page can open without a failed request, for example a fixture flag `?error=unavailable`.

The fixture-stage page showed search, an entity summary (id, preferred title or name, identity status, localization status, external ids, alias provenance), the quality queues, and deep links of the form `/admin?q=&kind=film&id=&queue=`. That describes the old fixture. The live pages show none of those ids, marks or queues; see [the page](../api/admin.md#the-page). Empty, loading, and error states are visible. Loading is local only: the fixture returns on the same turn, or the page may show the loading state in a test harness. There is no background refresh.

The adapter always calls AIR-123 with an explicit `limit`. With no page-size control it passes 25. It never omits `limit`. A test that calls the adapter's library wrapper with `limit` omitted or `limit: 0` shows the `invalid_limit` error state and does not render a result page. A test that loads the page with no size selected asserts the library call received `limit: 25`.

Keyboard: the search field, queue controls, and results are reachable in order; Escape clears the query. Check the page in a local browser at a desktop width around 1280 px and a mobile width around 390 px, and report that check in the PR. Do not commit screenshots. The public movie UI is unchanged.

Deploying the static page is allowed only while the data module stays the fixture. Adding a live client in that PR is a failure of this boundary even if the route is unused.

The page was `public/admin.html`, `public/admin.css`, and `public/admin.js`, and the fixture adapter `src/admin/fixtures.js` was the only caller of the query library. `build.mjs` served `/admin` and `/admin.css` as static assets and built `/admin.js` with `src/admin/bundle.js`, which strips `import` and `export` and concatenated the library, the fixture adapter, and the page script; today it concatenates the API client and the page script instead. The existing asset lookup serves `/admin`; `/film/...` and `/events` still map to the movie page. `?loading=1` was the local loading harness and returned before any library call, as did `?error=unavailable`; both harness parameters are gone, the live page shows its real loading and error states. A blank `q` is not a search. A present query, including whitespace or punctuation, is passed through so an empty or invalid query cannot list every record. Search and queue together are read in full through the library cursor, then intersected by id before the combined page is cut to 25. Queue counts use that full read. Search rows are kept so `collision` stays visible. The page has no size control and always passes `25` into each library call, except a harness call that sets `limit: 0` to show `invalid_limit`.

## Live API requirements

`src/admin/read.js` implements the route; [the route contract](../api/admin.md) is the request-level description. It is a read-only adapter behind the existing Access application: only `GET` for reads, no write path, no delivered event, and no read of the resolver lease, the continuation, the resolution ledger or `discovery-latest.json`. Collection routes default a missing `limit` to 25 and refuse anything that is not an integer from 1 to 25 with 400 `invalid_limit`.

`tests/admin-programme-read-guard.mjs` fails if an Admin module reads the run's programme document; there is no allowed exception.

## Risks and the checks that hold

| Risk | What would go wrong | Check before enablement |
| --- | --- | --- |
| Writing GET | An admin poll repairs events or seeds a rating | The admin handlers call no writer and not `enrichmentView` (a test checks the source), and `tests/get-write-audit.mjs` holds every GET to no effect |
| Bucket scan | Opening `/admin` lists the bucket or `enrichment/films/` | The reads are bounded D1 SELECTs and named keys; `tests/get-side-effects.mjs` records them |
| Resolver interference | A search reads the lease, continuation, or resolution ledger and is mistaken for AIR-69 activity | Those keys are absent from the handler. AIR-69 is closed or explicitly still excluded |
| Stale continuation | A publication between pages breaks paging | Live cursors are keyset and bound to no data version |
| Anonymous admin | A new route is excluded from Access | No Access bypass. The route stays on the existing Worker hostname. No token in the client |
| Page reaching another API | The page script calls a writer or another route | Bundle test: the page bundle names only `/api/admin`, sends the catalogue GETs and the one confirmed film-title POST with the browser session, and carries no token |
| Schema edit | An alias index is added to frozen `0001` | No migration in the admin PRs |
| Publish-path change | A new index object is written from EPG commit | Not part of the read route; a separate card |
| Private data in git | A fixture copies the live watchlist | Fixture ids and titles are synthetic. Review the fixture file |
| Model or TMDB on search | A miss triggers discovery | No `fetch` to TMDB and no discovery call in the handler |

Rollback of the live read is a revert of the route and the page. It does not delete R2 objects, because the route has written none.

## Resolver independence

The scored resolver ([AIR-69](https://trello.com/c/FlcWZX7W)) was accepted before the live route landed; the constraints above still hold so that an admin read can never be mistaken for resolver activity: the route reads neither the lease, the continuation, the resolution ledger nor the discovery snapshot, writes nothing at EPG publish, and starts no sync, chunk, prediction or migration. [ADR 0005](../../adr/0005-external-chatgpt-tasks.md) keeps unattended EPG and prediction on external ChatGPT Scheduled Tasks; this contract adds no Worker cron and does not enable, disable or trigger those tasks. R2 stays authoritative; D1 is not the admin source and the route authorizes no reviewed-title or reviewed-name write.

## Canonical Person reads (Accepted target, AIR-982)

[ADR 0270](../../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) (**Accepted** 2026-12-21) adds Person search, detail and filmography reads over the shared canonical reader; they write nothing, are bounded and indexed, branch on `canonical_person_authority.mode` and answer typed `unavailable` instead of reading the programme snapshot. **Deployed** (22 December 2026); [0092 is applied](../../evidence/d1-migration/air-982-0092-apply-2026-12-22.md), and the term index was [backfilled and its marker opened](../../evidence/d1-migration/air-982-backfill-marker-open-2026-12-23.md) on 23 December 2026 (name search in the Admin UI not yet verified). Id, key and roleId lookups, detail and filmography do not use the index.

## Live reads of owning facts (Accepted target, [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md))

Current behavior for the **Film quality queues** since [AIR-1024](https://trello.com/c/Mw2z3pt8) (slice S2) and for the **Person quality queues** and the overview since [AIR-1025](https://trello.com/c/RNE658lu) (slice S3), with the explicit all-catalogue population since [AIR-1026](https://trello.com/c/YoB728Uf) (slice S4, [route contract](../api/admin.md#all-catalogue-queues)); the pinned snapshot and in-memory paging that preceded it are removed (AIR-1032). The model:

- **Population:** programme members of the current published run, read per request (default), or all admitted Films and People (explicit filter). An unmapped or doubly owned member is a typed row without an action.
- **Queues:** predicates over current facts. A predicate that cannot be evaluated is `unavailable`, never `0`.
- **Cursors:** keyset, bound to the query and not to any data version. A publication or edit never makes one stale; counts and pages may drift.
- **Writes:** unchanged, with their own version checks. The title review stays limited to Films in the programme.

### The live reader (AIR-1023) and the Film queues (AIR-1024)

`src/admin-live-reader.js` implements the population and fact reads of ADR 0273. `build.mjs` bundles it as `AdminLiveReader`; `GET /api/admin/overview`, `GET /api/admin/films` and `GET /api/admin/people?queue=` call it ([route contract](../api/admin.md#routes)), and so does the [title review record](../api/admin.md#review-record-air-1027) (slice S5, AIR-1027: `readAdminLiveReview`). [`GET /api/admin/health`](../api/admin.md#data-health-get-apiadminhealth) reads the programme through it too (slice S6, AIR-1028: `health: true` adds the people format, synopsis and credit presence, genres and the run's publication time). It reads only D1 and writes nothing. It takes no pin; every gate refusal (`film_person_held`, `film_person_unavailable`, `film_person_generation_moved`, `person_authority_legacy`, `programme_unavailable`) throws for the caller to answer as a typed 503.

The Film queues are `localization-missing`, `localization-provisional`, `localization-conflict`, `identity-unresolved`, `metadata-missing`, `metadata-failed` and `external-id-conflict`, plus `fingerprint-not-current` and `prediction-not-current`, which are visible and unavailable (`predictions_domain_not_read`). `identity-ambiguous`, `identity-rejected` and `metadata-stale` were removed. The Person queues are `localization-missing`, `localization-provisional`, `localization-conflict` and `external-id-conflict`, unavailable while the canonical Person authority is legacy. The table of queue codes above still describes the pure library.

| Function | Answer |
| --- | --- |
| `readAdminLiveProgramme(env, {kind, aliases})` | every programme record of one kind under one gate: `{kind, runId, readAt, items, unavailable}` |
| `readAdminLivePopulation(env, {kind, population, after, limit})` | one keyset page of at most 500: `{kind, population, runId, readAt, items, next}`. Programme Films are keyed by the stored member key; programme People and both all-catalogue lists by canonical id. `next` is null only at exhaustion. |
| `readAdminLiveReview(env, {filmId} or {storedId})` | the one mapped `programme` member of a Film by point reads: `member` with its facts and stored title aliases, `not_member` or `ambiguous` |
| `readAdminLiveFilms(env, members)` | records in the shape `src/domain/admin-query.js` judges, plus `unavailable` |
| `readAdminLiveNameFacts(env, personIds, {aliases})` | per Person the shared preferred name, the key states of the canonical Person card, or `redirected` / `not_found`; four statements per batch, one more for aliases |
| `readAdminLivePeople(env, personIds, {aliases})` | the queue-library records over those facts |
| `readAdminLivePersonQueue(env, {queue, query, after, limit, matches})` | one keyset batch (200) of the programme People, or (`population: 'all'`, 500) of all canonical People, under one gate: the predicate reads only the facts the queue asks, and only served rows (or, with a query, the batch's matches) are read whole |
| `readAdminLiveUntitled(env, {after, limit})` | one page of the Films with no stored title over all catalogue, most useful first ([order](../api/admin.md#all-catalogue-queues)): Film records plus `next` and `examined` |
| `countAdminLiveCatalogue(env)` | the all-catalogue counts SQL can compute (Film identity, metadata, external id) and the Film and Person totals; each Film predicate is equal to the queue predicate over the reader's record (`tests/admin-live-all-catalogue.mjs`) |

- **Identity.** A mapped Film is `resolved` with a trusted, non-conflicting `letterboxd` claim and a trusted, non-conflicting TMDB claim, `tmdb` (movie) or `tmdb_tv` ([ADR 0273 amendment 6](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-24-6-a-verified-tv-identity-is-a-tmdb-identity)); otherwise `unresolved`.
- **Mapping.** A member whose key has no claim, a claim held by more than one Film, a retired owner or an unreadable key stays a row with `filmId: null` and `mapping` `no_film`, `claim_conflict`, `retired` or `invalid_key`. It has identity `unresolved` and nothing else to judge. The claim rule is the admission writer's (`typedClaimVerdict`).
- **Programme People.** The holders of the mapped Films' canonical credits: every director and the first ten actors of each Film.
- **Films.** Titles are the shared display title resolver's (`title.state` `value`, `absent`, `conflict` or `unavailable`). `localization-conflict` is its owner conflict, the `localization_conflict` rows of an owner or a review (`authority` `owner`, reason `owner_kept` or `reviewed_kept`) and the conflicts of an owner review that today's view applies (one with an owner title, aliases or title reviews; a review holding only conflicts is ignored); each item names its `origin`. A value held by an automatic source does not enter ([ADR 0273 amendment 2](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-23-2-what-enters-the-localization-conflict-queue)). An applied review replaces its own list of conflicts. Metadata is missing when there is no `film_metadata` row; `failed` is a `needs_attention` `core` or `credits` state, with `enrichmentState` saying whether the Film has any state.
- **People.** `localization-conflict` is a canonical name conflict of the owner tier and the conflicts of an applied owner review. The preferred value is the owner-reviewed or accepted name; without one the Person is `missing`. Owner and external names are `reviewed`, AI and historical names `provisional`.
- **No programme copy.** The reader takes the run id and its membership from the publication and nothing else ([ADR 0273 amendment 9](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-25-9-no-admin-read-of-the-programme-document)).
- **Owner-reviewed Person names.** The owner overlay is today's `adminPersonSubject` with the shared `reconcilePersonName`: a live name (accepted) that differs from the owner's reviewed one adds an `owner_kept` conflict and stays a searchable alias. A caller outside the Worker bundle loads those sources with `scripts/admin-live-domain.mjs`.
- **Unreadable facts.** The record omits the field (or carries `null`) and `unavailable` names the queue code with a reason: it must never be counted as zero. Unreadable owner reviews make the three localization queues unavailable.

`tests/admin-live-reader.mjs` compares the reader with the retired snapshot's projection of the same data and lists every intended queue and population difference; `tests/admin-live-film-queues.mjs`, `tests/admin-live-person-queues.mjs` and `tests/admin-live-all-catalogue.mjs` cover the routes (all catalogue cost: [evidence](../../evidence/architecture/air-1026-admin-all-catalogue-2026-12-23.md)). Cost: [reader](../../evidence/architecture/air-1023-admin-live-reader-cost-2026-12-23.md), [routes and production comparison](../../evidence/architecture/air-1024-admin-live-film-queues-2026-12-23.md), [health](../../evidence/architecture/air-1028-admin-live-health-2026-12-23.md). `tests/admin-live-health.mjs` covers the health route.
