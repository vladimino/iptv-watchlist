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
| `aliases[]` | `kind: title`, `value`, `provenance.source` (`letterboxd`, `epg`, and later merges). The admin reader also merges the published film's alias strings (`programme`), the dictionary entry's `aliases` (`dictionary`) and, when the owner overlay has title aliases without an owner-reviewed localization, those stored aliases. Owner and `previousPreferred` provenance wins when the same text is already on the record | Alias text is not a reviewed title |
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
| `localization-missing` | `localization.status === 'missing'` |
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
| `film_dimension`, `person_dimension` (D1) | Provisional titles and Person names | Outside the EPG generation. The version a pin carries is `d1:<Film/Person generation>`. The former R2 mirrors `titles.json` and `people.json` are not read ([AIR-819](https://trello.com/c/yIs9S6AZ)) |
| `film_metadata` (D1) | Canonical Film metadata (the archive preview that read it here is deleted, AIR-1081) | Separate from the programme pin. The R2 mirror `metadata.json` is not read |
| `epg/discovery-latest.json`, `epg/discovery-resolution.json` | Observation ledger and decisions | Hot path of the resolver AIR-69 is watching. Not an admin catalog |
| `epg/discovered-films.json` | Verified discovered catalog | Generation-pinned shows. Still not a search index |
| `epg/resolver-lease.json`, `epg/resolver-continuation.json` | In-flight resolver coordination | Do not read these on an admin page load |
| `enrichment/films/<id>/fingerprint.json`, `predictions.json` | Per-film prediction state | Point reads exist for diagnostics. Listing the prefix is a scan |
| The D1-derived view index, `enrichment/prediction-queue.json` | Dashboard and queue projections | Not Film identity |
| Lifecycle `*.lifecycle.json` sidecars | Computed by `readLifecycle` | Forbidden from replacing `discovery-latest` or predictions. Nothing in the Worker writes them on a GET |
| D1 `film` / `person` tables | Offline and future migration | Empty of production authority until a separate cutover |

One admin response must name its pin, and that pin must cover every object the page was built from. [ADR 0008](../../adr/0008-atomic-epg-publication.md) makes the published generation the coherent EPG snapshot for programme, discovery-latest, and discovered-films. The D1 dictionaries stay outside that object and change on their own, so the same `programmeRunId` does not mean the same search page. The AIR-124 pin is the generation id plus the version of the generation programme object and of both dictionaries. `skew` only reports a snapshot without dictionaries or clocks. It still returns the page. `stale_pin` means the caller asked to continue against a version tuple that is no longer the tuple just read, so the handler returns no items. The read order and the negative cases are in the AIR-124 section. [ADR 0007](../../adr/0007-persistent-discovery-evidence.md) keeps the resolution ledger as candidate evidence, not canonical Film. An unresolved observation is not a Film row. Those rows are a third set and are not part of `programme.json`.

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
- `GET /api/enrichment/diagnostics/export` does not write. `group=global` reads a fixed key list that includes `programme.json` and `epg/discovered-films.json`. `group=films` lists `enrichment/films/` 24 keys at a time. That is a prefix scan, not a search index. Admin search must not use it.
- MCP reads that stay off the write tools: `probe_read`, `epg_status`, `epg_pipeline_status`, `enrichment_schema`, `enrichment_profile`, `enrichment_runner`, `enrichment_queue`, `prediction_queue_overview`, `prediction_film_diagnostics` (one stored film id), `prediction_pending` (one page of queue ids, limit 1–20). None of them is a Film/Person text search. `prediction_pending` is the pagination shape to copy: a pinned snapshot, an opaque cursor, and no storage list.

The live admin route is `GET /api/admin/*` ([contract](../api/admin.md)). Its snapshot routes read the four objects below and nothing else; the overview and the queues are [live reads](#live-reads-of-owning-facts-accepted-target-adr-0273). There is still no in-Worker call to `readLifecycle`.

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

1. The pure library (`src/domain/admin-query.js`) searches and classifies arrays the caller already holds. No I/O.
2. The `/admin` page holds no data of its own: it reads the live route with the owner's browser session and shows what the route returns.
3. The live route loads one immutable snapshot: the published-generation pointer, `epg/generations/<programmeRunId>/programme.json`, the D1 titles and Person names, and `admin/owner-reviews.json`. It projects that snapshot and runs the library functions in memory. A later page is served only when every version in the pin still matches, including the review object's etag. A warm isolate keeps that projection, keyed by the full version tuple, and drops it when any version changes. It does not list the bucket, and a matching `programmeRunId` is not proof that the dictionaries or the review object are unchanged.
4. Quality rows that exist only on the discovery ledger (an unresolved observation with no programme film) need a **generation-scoped index object written at EPG publish**, not a GET. That writer is a separate change and is not part of the live route.

## What is live and what is not

| Work | State |
| --- | --- |
| Pure query library | Storage-neutral functions and deterministic tests; bundled into the Worker as the `AdminQuery` namespace (`scoped`) and no longer into the page |
| `/admin/films` and `/admin/people` pages | Live client over the canonical Film and Person search and detail routes with the owner's Access session; search and record in the URL, cursors in memory; «Фильмы» also reads the one queue `localization-missing` over all catalogue, «Люди» no queue ([page](../api/admin.md#the-page)) |
| Programme-snapshot search and queues | Live, read-only, over the pinned published generation, the two dictionaries and `admin/owner-reviews.json` |
| Fingerprint and prediction queues | Not served by the route (`queue_unavailable`): that state is under `enrichment/`, which the snapshot read does not load. A later card decides whether a bounded read of the view index or a publish-time index serves them |
| Letterboxd archive preview (deleted by AIR-1081; historical row) | Programme members are `published_epg_member` of the current run and a member's TMDB link is its Film's claim; the run's programme document supplies only the title inputs ([AIR-1031](https://trello.com/c/vSrTTnNw), [route contract](../api/admin.md#letterboxd-archive-preview-post-apiadminletterboxd-archivepreview)). Matcher rules and the no-write preview are unchanged |
| Point read of one prediction via MCP `prediction_film_diagnostics` | Prediction diagnosis only. Not a catalog search |
| Limbo inventory of stuck and waiting films | Live, read-only: `GET /api/admin/limbo` reads the live Film records of the published programme (no snapshot, no list pin, keyset cursor; [AIR-1030](https://trello.com/c/P6ww8exa)) plus the prediction queue and the view index and evaluates the [data health model](data-health.md#limbo-inventory) ([route contract](../api/admin.md#limbo-inventory)). Films and unresolved EPG observations (from the Discovery observation index, whose coverage is declared partial: only observations that already have a decision); no Letterboxd candidates |
| Unverified Letterboxd candidates across all archives, and a ledger-wide view of observations without a decision | Live, read-only: `GET /api/admin/identity-work` ([contract](identity-work-inventory.md), [ADR 0170](../../adr/0170-unified-identity-work-inventory.md)). Candidates are paged one archive per request from the derived registry plus one bounded listing; counts are labelled registry estimates and enumeration, counts and page are reported separately, never as one coverage word. Observations are the Limbo reader's, still declared partial. No list pin: its film, observation and Diary lanes are paged by age and key. Without a readable observation index the lanes report unavailable, never none; nothing here writes |
| D1 `readFilm` / `readPerson` as the admin source | The admin reads dictionaries through the canonical catalog reader while the Film/Person marker is `open`; it never reads the frozen `titles.json` / `people.json` |
| Reviewed-name write ([AIR-54](https://trello.com/c/yKtj1ahy)) | Live as [`POST /api/admin/people/<id>/name-review`](../api/admin.md#person-name-confirmation-post-apiadminpeopleidname-review). `effect: add_alias` stores one alias and does not replace the preferred name. `effect: promote`, and a command that omits `effect`, review the preferred name. Either way the route writes the `people` map of `admin/owner-reviews.json` and copies `films`. The catalogue GET stays a read |
| Reviewed-title write ([AIR-53](https://trello.com/c/gkuy1awG)) | Live as [`POST /api/admin/films/<storedId>/title-review`](../api/admin.md#film-title-review-post-apiadminfilmsstoredidtitle-review). `effect: add_alias` stores one alias and does not replace the preferred title. `effect: promote`, and a command that omits `effect`, review the preferred title. Either way the route writes one `films` entry of `admin/owner-reviews.json` and copies `people`. The catalogue GET stays a read |

## AIR-123 query contract

Implement a storage-neutral module. It accepts records and returns pages. It must not import the Worker, the R2 SDK, `fetch`, or the domain reader. Callers may build records with `filmView` / `personView` in their own tests; the query module itself stays pure.

Film record fields the functions read: `id`, `preferred` (localized value or null), `originalTitle`, `epgTitle`, `aliases[]`, `externalIds[]`, `identity`, `metadata`, `localization`, `fingerprint`, `prediction`, `localizationConflicts`, and optional `storedId`. Person record fields: `id`, `roleId`, `preferred`, `original`, `aliases[]`, `externalIds[]`, `localization`, `localizationConflicts`. Ignore unknown fields. Do not require synopsis, shows, or prediction payloads.

```text
searchFilms(records, { query, limit, cursor }) -> { pin: null, items, nextCursor }
searchPeople(records, { query, limit, cursor }) -> { pin: null, items, nextCursor }
filmQueue(records, { queue, limit, cursor }) -> { pin: null, items, nextCursor }
personQueue(records, { queue, limit, cursor }) -> { pin: null, items, nextCursor }
getFilm(records, id) -> record | null
getPerson(records, id) -> record | null
```

- `pin` is always `null` from the library. The live route names its own pin beside the page. The offline cursor is still bound to the records array the caller passed: a different array is `stale_cursor` even when ids match.
- `limit` is required and must be an integer from 1 to 25. The function does not substitute a default. A missing, non-integer, or out-of-range value returns `{ error: 'invalid_limit' }` and no `items`. The HTTP adapter and the page client are the only places that choose 25, and they pass that integer in. The library never sees an omitted limit.
- `cursor` is opaque. It is valid only for the same records array, the same query or queue, and the same limit. A mismatched cursor returns an error result `{ error: 'stale_cursor' }`, not an empty page.
- Sort a search by rank, then `id` ascending with `en` comparison. Ranks: `0` exact external id, `1` exact preferred, `2` exact original or alias, `3` prefix of any of those, `4` substring. Tokens of a multi-word query are AND. Fold Latin diacritics, map `ё`/`Ё` to `е`, and compare case-insensitively. Do not score synopsis.
- Two records with the same folded preferred title are both returned. Each item includes `collision: true` when another item on the full result, not only the page, shares that folded title. Do not merge them. This flag is a search result, not the identity collision in [ADR 0009](../../adr/0009-canonical-film-person-identity.md). It does not authorize linking films or unifying two Person role ids.
- `filmQueue` accepts every code in the table above. `personQueue` accepts only `localization-missing`, `localization-provisional`, `localization-conflict`, and `external-id-conflict`. Any other code is `{ error: 'unknown_queue' }`.
- `getFilm` / `getPerson` follow no redirects. Redirects are data on the record, not a hidden hop.
- Items are the supplied records plus `rank` and `collision` on searches. Do not drop fields and do not add a model score.

Tests must cover empty query (error, not "all records"), empty records, the rank order, Cyrillic `ё`, a collision, every queue code, a stale cursor, a missing `limit`, and `limit` values `0`, `26`, and `1.5`. `limit` 1 and `limit` 25 succeed. No network. The library tests must not accept a call that omits `limit`.

The library is `src/domain/admin-query.js`. `build.mjs` adds it to the Worker script as the `AdminQuery` namespace (`scoped` in `scripts/bundle-scope.mjs` wraps the module in one constant, so none of its helpers becomes a global of the concatenated script). `public/app.js` does not import it, and the `/admin.js` asset no longer carries it: the page reads the route. Beside the paging functions the module exports `filmQueueCounts` / `personQueueCounts` (the count of every queue over an array) and `filmQueueRecords` / `personQueueRecords` (the sorted records of one queue, for a search narrowed by a queue); they follow the same rules as the pages and return `{ error }` for a non-array or an unknown code.

These choices fix points the signature alone leaves open:

- An error result is `{ error, pin: null }` and has no `items`. Check `invalid_records` when `records` is not an array, then `invalid_limit`, then `invalid_query` or `unknown_queue`, then `stale_cursor`. Non-object entries inside the array are skipped.
- `invalid_query` is a missing, non-string, or blank query, including a query that folds to no tokens. The library does not apply the 200-character HTTP cap and does not coerce `"25"` into a limit. The route parses the query string before the call.
- Exact ranks 0–2 compare the whole folded query. Otherwise every token must match, and the record rank is the worst token rank. `epgTitle` and a person's `original` rank with original and alias. External ids match `value` only. `roleId` and synopsis are not search fields.
- Folding strips Latin diacritics, maps `ё` to `е`, folds case, and turns other punctuation into spaces.
- Queue rows are ordered by `id` with `en` comparison. They are copies without `rank` or `collision`. `fingerprint-not-current` and `prediction-not-current` include a missing status because the rule is `!== 'current'`. The other queues require the listed status. `resolving` is in none of them.
- `collision` is true only for a non-empty folded `preferred` shared by two or more rows of the full result. An empty preferred is not a collision.
- The cursor is opaque. It binds the operation, the folded query or queue code, the limit, and a SHA-256 of `JSON.stringify(records)` in caller order. The same ids with a different field, a different key order, or a different array are `stale_cursor`. An unreadable cursor is `stale_cursor` as well.
- `getFilm` and `getPerson` return the first caller record with that `id`, or `null`. They do not copy it and do not read `redirects`.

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

These are the design constraints the live route satisfies; `src/admin/read.js` implements them and [the route contract](../api/admin.md) is the request-level description. The route is a read-only adapter behind the existing Access application. Routes, all `GET` (the implementation adds `/api/admin/overview` for the queue counts):

- `/api/admin/films?q=&queue=&limit=&cursor=` — `q` without `queue` is 400 `invalid_query` ([AIR-940](https://trello.com/c/vNY1z8kR)); catalogue Film search is `GET /api/admin/film-search`. Queue listing and queue-scoped search are live reads with no pin ([ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md), AIR-1024).
- `/api/admin/films/:id?pin=`
- `/api/admin/people?q=&queue=&limit=&cursor=&pin=`
- `/api/admin/people/:id?pin=`

The handler loads only `epg/published-generation.json`, the generation programme object, the owner-review overlay and the D1 titles and Person names. It builds library records from that programme and those dictionaries, then calls the library functions with an explicit `limit`. It does not import a write path, delivers no event, and does not read the resolver lease, the continuation, the resolution ledger, or `discovery-latest.json`.

The catalogue body is `epg/generations/<programmeRunId>/programme.json`, not the live root `programme.json`. `loadJSON` already prefers the generation object after reading the published pointer. Root `programme.json` can still hold the previous generation until `copyEpgGeneration` finishes, so reading the new pointer together with the root file would join two generations. AIR-124 does not fall back to the root key.

Read order for one snapshot:

1. GET `epg/published-generation.json`. Require `phase === 'published'` and a `programmeRunId`. Keep the object etag.
2. GET `epg/generations/<programmeRunId>/programme.json`. Require `body.runId` to equal that `programmeRunId`. Keep the object etag. If the object is missing, or `runId` differs, stop. Do not read root `programme.json` instead.
3. GET the pointer again. If its etag or `programmeRunId` differs from step 1, discard the programme body. One full retry is allowed. A second mismatch returns 503 `programme_unavailable` when the client sent no pin, and 409 `stale_pin` when it did. Do not pair the first programme body with the second pointer.
4. Read the D1 titles and Person names of the films and people the programme names (`catalogTitlesFromD1`, `catalogPeopleFromD1`). Their version is `d1:<generation>` of the Film/Person marker. A failed read is a 503. Only the explicit local stand-in has no dictionary: an empty map and an empty version.
5. GET `admin/owner-reviews.json` and keep its etag. A missing object is an empty document and an empty version, not a 503. This read does not write it.

Each version of an R2 object is the raw R2 etag. If the object exists and the etag is empty, hash the loaded bytes and use that hash. A missing etag is not "unchanged". `updatedAt` is not the match key: the dictionaries have no document clock, and two different bodies can share a timestamp.

The handler may keep one immutable in-memory projection, replaced as a whole and keyed by the version tuple. Reuse it only after every version in the tuple has been checked again. A matching `programmeRunId` is not that check. The cache is not a new R2 object and is not written from EPG publish.

Page size follows one rule. The library requires an integer `limit` from 1 to 25 and does not default. The route applies the default at the HTTP boundary of the collection routes: a missing `limit` query parameter becomes 25 before the library is called. A present value that is not an integer from 1 to 25 is 400 `invalid_limit`, and the library is not called. Detail routes do not take `limit`. The page client uses the same split: it passes 25 and never calls the route without a limit.

Performance:

- A cold snapshot is the pointer, the generation programme object, the pointer again, the two dictionaries and `admin/owner-reviews.json`. No `BUCKET.list`. No per-result R2 get. No TMDB and no model call.
- A warm isolate adds only the version checks for a tuple it already holds.
- The response body for a page stays a projection, not the raw programme object.

Snapshot pin, returned on every success. It is an opaque server value. Clients send it back as `pin` and do not assemble it from `programmeRunId`.

```text
pin: {
  programmeRunId,
  generationEtag,
  programmeEtag,
  titlesVersion,
  peopleVersion,
  reviewsVersion,
  programmeUpdatedAt,
  titlesUpdatedAt,
  peopleUpdatedAt,
  skew,
  skewReasons
}
```

`titlesVersion` and `peopleVersion` are `d1:<generation>`, or null under the explicit local stand-in. `reviewsVersion` is the etag, the content hash, or null when that object is absent. `programmeUpdatedAt` is the JSON clock when the body has one, otherwise the R2 `uploaded` time, otherwise null; `titlesUpdatedAt` and `peopleUpdatedAt` are always null. A pin matches only when `programmeRunId`, `generationEtag`, `programmeEtag`, `titlesVersion`, `peopleVersion` and `reviewsVersion` all match the tuple just read. The timestamp fields are not a match key. The HTTP pin is version `2`; a version `1` pin does not parse.

`skew` is diagnostic. A true value still returns the page, and a cursor minted for that pin stays valid while the versions match. `skewReasons` may contain:

| Reason | When |
| --- | --- |
| `dictionary_missing` | The explicit local stand-in, which has no D1 dictionary |
| `timestamp_missing` | The same stand-in, and the programme has neither a JSON `updatedAt` nor an R2 `uploaded` time |

At an open Film/Person marker `skewReasons` is empty: the D1 dictionaries are read with the snapshot and have no clock of their own. The former reasons `titles_newer`, `people_newer` and `dictionary_older` compared the upload times of the R2 mirrors and are gone with that read (AIR-819).

`stale_pin` means the request cannot be continued safely. The client sent a pin whose versions are not the tuple just read, including a move of only the Film/Person generation or a change of only `admin/owner-reviews.json`. The handler returns 409 `{ error: 'stale_pin' }` and no `items`. It does not fill the page from the new tuple under the old pin. The client starts again without a pin.

Errors:

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_limit` | `limit` is present and is not an integer 1–25. An omitted `limit` becomes 25 and is not an error |
| 400 | `invalid_query` | `q` is present and blank, or longer than 200 characters |
| 400 | `invalid_pin` | `pin` is present and cannot be parsed. A pin that parses but does not match the loaded versions is 409, not 400 |
| 400 | `unknown_queue` | `queue` is not in the table above |
| 400 | `stale_cursor` | The request pin matches the loaded tuple, but the cursor was not minted for that pin, query, queue, and limit |
| 404 | `not_found` | Id is absent from the programme object in the matched pin |
| 409 | `stale_pin` | The supplied pin differs in `programmeRunId` or in any of `generationEtag`, `programmeEtag`, `titlesVersion`, `peopleVersion`, `reviewsVersion` |
| 503 | `programme_unavailable` | The pointer is missing, not `published`, or the generation programme object is missing or has a different `runId`. No sync is started, and root `programme.json` is not used as a substitute |

A 5xx from R2 is a failure of this read. The handler does not retry into a writer. The page shows the error state and does not fall back to the fixture.

`nextCursor` is null on the last page. The cursor encodes the full pin tuple, the query or queue, the limit, and the last item id. It is not an R2 list cursor. A cursor minted for an older titles or people version is `stale_pin` while the request still carries that old pin, and `stale_cursor` when the request pin already matches the new tuple. Either response omits `items`.

Negative cases covered by `tests/admin-read-api.mjs`:

| After the pin was minted | Request | Response |
| --- | --- | --- |
| Only the Film/Person generation moves | The same pin, or a cursor minted for it | 409 `stale_pin`, no `items` |
| The published generation or the programme etag changes | The same pin, or a cursor minted for it | 409 `stale_pin`, no `items`. Page 2 of generation A is not filled with films from generation B |
| The local stand-in has no dictionary, and every version is unchanged | No pin, then the pin from that response | 200 with `skew` and `dictionary_missing`. The next page sent with that pin is 200 |
| The generation programme object is missing, or its `runId` disagrees with the pointer | Any | 503 `programme_unavailable`. Root `programme.json` is not read |
| `limit` is omitted | A search | 200, and the library is called with `limit` 25 |
| `limit` is `0`, `26`, `1.5`, or `abc` | A search | 400 `invalid_limit`, and the library is not called |

Where the implementation fixes a point this section left open: the pin is one opaque string beside a readable `snapshot` object; the cursor carries the pin it was minted under in front of the library cursor; `now` for every dimension is the programme clock, so a snapshot projects identically on every isolate; the fingerprint and prediction queues answer `queue_unavailable` instead of counting every film as not current; an exception from the R2 binding is 503 `storage_unavailable`.

## Risks and the checks that hold

| Risk | What would go wrong | Check before enablement |
| --- | --- | --- |
| Writing GET | An admin poll repairs events or seeds a rating | The admin handlers call no writer and not `enrichmentView` (a test checks the source), and `tests/get-write-audit.mjs` holds every GET to no effect |
| Bucket scan | Opening `/admin` lists the bucket or `enrichment/films/` | The handler reads only `epg/published-generation.json`, `epg/generations/<runId>/programme.json`, and `admin/owner-reviews.json`, plus bounded D1 SELECTs. Assert no `list` and no fallback to root `programme.json` |
| Resolver interference | A search reads the lease, continuation, or resolution ledger and is mistaken for AIR-69 activity | Those keys are absent from the handler. AIR-69 is closed or explicitly still excluded |
| `skew` treated as a failed read | A missing dictionary hides a valid page | `skew: true` still returns `items`. The local stand-in expects 200 and `dictionary_missing` |
| Stale continuation | Page 2 keeps generation A after only the Film/Person generation, or the published generation, changes | 409 `stale_pin` and no `items` for each of those changes |
| `programmeRunId` used as the whole pin | The same run id with a new Film/Person generation returns the next page | The match key includes `titlesVersion` and `peopleVersion`. The generation-only case expects 409 |
| Anonymous admin | A new route is excluded from Access | No Access bypass. The route stays on the existing Worker hostname. No token in the client |
| Page reaching another API | The page script calls a writer or another route | Bundle test: the page bundle names only `/api/admin`, sends the catalogue GETs and the one confirmed film-title POST with the browser session, and carries no token |
| D1 mistaken for production | Admin reads an empty or stale SQLite | The route does not open D1. The contract says R2 programme snapshot |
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

Current behavior for the **Film quality queues** since [AIR-1024](https://trello.com/c/Mw2z3pt8) (slice S2) and for the **Person quality queues** and the overview since [AIR-1025](https://trello.com/c/RNE658lu) (slice S3), with the explicit all-catalogue population since [AIR-1026](https://trello.com/c/YoB728Uf) (slice S4, [route contract](../api/admin.md#all-catalogue-queues)); for every other surface the sections above stay the contract until it switches. The target replaces the pinned snapshot and in-memory paging with:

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
| `readAdminLiveFilms(env, members, {runId})` | records in the shape `src/domain/admin-query.js` judges, plus `unavailable` |
| `readAdminLiveNameFacts(env, personIds, {aliases})` | per Person the shared preferred name, the key states of the canonical Person card, or `redirected` / `not_found`; four statements per batch, one more for aliases |
| `readAdminLivePeople(env, personIds, {aliases, runId})` | the queue-library records over those facts |
| `readAdminLivePersonQueue(env, {queue, query, after, limit, matches})` | one keyset batch (200) of the programme People, or (`population: 'all'`, 500) of all canonical People, under one gate: the predicate reads only the facts the queue asks, and only served rows (or, with a query, the batch's matches) are read whole |
| `readAdminLiveUntitled(env, {after, limit})` | one page of the Films with no stored title over all catalogue, most useful first ([order](../api/admin.md#all-catalogue-queues)): Film records plus `next` and `examined` |
| `countAdminLiveCatalogue(env)` | the all-catalogue counts SQL can compute (Film identity, metadata, external id) and the Film and Person totals; each Film predicate is equal to the queue predicate over the reader's record (`tests/admin-live-all-catalogue.mjs`) |
| `countAdminLiveConflictAdditions(env)` | Films and People the live `localization-conflict` queue adds over today's (`scripts/admin-live-conflict-count.mjs` runs it read-only against D1) |

- **Identity.** A mapped Film is `resolved` with a trusted, non-conflicting `letterboxd` claim and a trusted, non-conflicting TMDB claim, `tmdb` (movie) or `tmdb_tv` ([ADR 0273 amendment 6](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-24-6-a-verified-tv-identity-is-a-tmdb-identity)); otherwise `unresolved`.
- **Mapping.** A member whose key has no claim, a claim held by more than one Film, a retired owner or an unreadable key stays a row with `filmId: null` and `mapping` `no_film`, `claim_conflict`, `retired` or `invalid_key`. It has identity `unresolved` and nothing else to judge. The claim rule is the admission writer's (`typedClaimVerdict`).
- **Programme People.** The holders of the mapped Films' canonical credits: every director and the first ten actors of each Film.
- **Films.** Titles are the shared display title resolver's (`title.state` `value`, `absent`, `conflict` or `unavailable`). `localization-conflict` is its owner conflict, the `localization_conflict` rows of an owner or a review (`authority` `owner`, reason `owner_kept` or `reviewed_kept`) and the conflicts of an owner review that today's view applies (one with an owner title, aliases or title reviews; a review holding only conflicts is ignored); each item names its `origin`. A value held by an automatic source does not enter ([ADR 0273 amendment 2](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-23-2-what-enters-the-localization-conflict-queue)). For today's count, an applied review's conflicts replace the programme copy's ones. Metadata is missing when there is no `film_metadata` row; `failed` is a `needs_attention` `core` or `credits` state, with `enrichmentState` saying whether the Film has any state.
- **People.** `localization-conflict` is a canonical name conflict of the owner tier and the conflicts of an applied owner review. The preferred value is the owner-reviewed or accepted name; without one, a programme name that differs from the original stands in as `provisional`. Owner and external names are `reviewed`, AI and historical names `provisional`.
- **Programme copy.** With a `runId` (and always in the whole-programme read) the run's programme document adds search inputs and the stand-in name. All-catalogue records have no such inputs, so their search finds canonical values, claims, record role ids and owner-review aliases only. They have no stand-in name either: a Person whose only name is the programme's is `provisional` over the programme and `missing` over all catalogue. This difference is intended to be visible, not repaired by a programme read in the all-catalogue mode.
- **Owner-reviewed Person names.** The owner overlay is today's `adminPersonSubject` with the shared `reconcilePersonName`: a live name (accepted, else the programme stand-in) that differs from the owner's reviewed one adds an `owner_kept` conflict and stays a searchable alias. A caller outside the Worker bundle loads those sources with `scripts/admin-live-domain.mjs`.
- **Unreadable facts.** The record omits the field (or carries `null`) and `unavailable` names the queue code with a reason: it must never be counted as zero. Unreadable owner reviews make the three localization queues unavailable.

`tests/admin-live-reader.mjs` compares the reader with today's projection of the same data and lists every intended queue and population difference; `tests/admin-live-film-queues.mjs`, `tests/admin-live-person-queues.mjs` and `tests/admin-live-all-catalogue.mjs` cover the routes (all catalogue cost: [evidence](../../evidence/architecture/air-1026-admin-all-catalogue-2026-12-23.md)). Cost: [reader](../../evidence/architecture/air-1023-admin-live-reader-cost-2026-12-23.md), [routes and production comparison](../../evidence/architecture/air-1024-admin-live-film-queues-2026-12-23.md), [health](../../evidence/architecture/air-1028-admin-live-health-2026-12-23.md). `tests/admin-live-health.mjs` covers the health route.
