# AIR-961: canonical poster readers, dormant preparation (ADR 0244 node D8a-pre)

**Date:** 2026-12-16 (Europe/Madrid). **Card:** [AIR-961](https://trello.com/c/l65BguOr), split out of [AIR-816](https://trello.com/c/xuJ72JqK) (D8a). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted, decision 2 and the D8a row). Prerequisites [AIR-723](https://trello.com/c/wsB3NpHW) (D0) and [AIR-813](https://trello.com/c/ZxwBAs6T) (D5c) are Done. [AIR-814](https://trello.com/c/qW7SvUlp) D6 is **not** required by this delivery and remains a prerequisite of the D8a cutover.
**Code state:** `main` `b1c8eee`. Every `path:line` below is a reading of source at that commit. **Known current code** (what a function does) is kept apart from **live facts not established** (what production holds or ran): nothing here observed production.
**Kind:** offline only. Source reading, the real legacy functions loaded in a `vm` (as `tests/catalog-posters.mjs` does) and one new pure module. No production read or census, no Worker, D1, R2, TMDB or Cloudflare call, no migration, flag, Task or write. **No live parity claim and no reader was switched.** The fixtures are synthetic rows in the real column shapes: they prove the contract of the verdict, not the real schema and not live data.

## Verdict

| Question | Result |
| --- | --- |
| Do ready canonical poster adapters already exist? | **Partly.** Bounded, indexed canonical *value* readers exist (`catalogMetadataFromD1`, `catalogMetadataTextByFilmId`). They return the stored value only: they supply **no** field provenance, **no** protection and **no** typed absence. The delivery adds a typed verdict over those facts and nothing else. |
| What was delivered? | `src/canonical-poster-verdict.js` (dormant, pure; one import, the shared `normalizeValue`/`valueDigest` of `src/film-metadata-provenance.js`), `tests/canonical-poster-verdict.mjs`, this inventory. |
| Reachable? | **No.** Not in the Worker script, mentioned by no source, route, Workflow, cron or script; asserted by the test. |
| Old path changed? | **No.** The diff touches no `src/` file other than the new module. |
| Needs D6 Done? | No. It reads and writes nothing. |

## Per-consumer inventory (actual routes)

Authority is **what the code reads**. Whether a path is the one production takes (marker values, which store holds the live copy) is a **live fact not established** here. "Cutover" is AIR-816 work after D6 and live parity.

| Consumer | Actual code path | Poster authority in the code | Absence and failure in the code | Live facts not established | Cutover (AIR-816) |
| --- | --- | --- | --- | --- | --- |
| Finds (`GET` available films) | `catalogAvailableRoute` `src/worker.js:1075` → `findsCatalogMetadata` `:369`. Normal path (reader present and gate `d1`): `catalogMetadataFromD1` identity pass, then `catalogMetadataTextByFilmId`; `findsHydratedRecords` `:355` overwrites `poster/year/url/title/original` of the record with the D1 text of the resolved Film. Degraded path (no reader or gate not `d1`): `catalogMetadataRead` `:391` loads `metadata.json` from R2. | the catalog record's own `poster`, hydrated from D1 `film_metadata`; then **`catalogPosters`/`posterFor` `:457` falls back** to the Letterboxd metadata cache `:467-473` | missing is `{poster:null, source:null}`; two disagreeing cache records for one TMDB id yield no poster; an identity claim conflict gives `identityBlocked` and no poster | marker mode in production; how many returned Films currently take the fallback (the route reports `posterCoverage`) | read the verdict; remove the fallback only after parity (owner decision) |
| Film page | `catalogFilmRoute` `:845` → `catalogMetadataRead` `:876` → `catalogFilmPage` `:696-708` (`catalogPosters(metadata)(film)`) | same stored-then-cache order | same; a D1 read failure throws `canonical_read_unavailable` | same | same |
| `GET /api/programme` | `src/worker.js:3578-3601`: `composeWatchlistRead` `:1841`, `programmeWithWatchlist`, `presentCatalogFilms` `src/sources.js:642` over the catalog generation copy from `catalogGenerationCopy` `:1045` | **catalog entries** (`catalogFilms`): the `poster` field of the catalog record in the `discovered-films.json` generation copy (the copy is read through `DiscoveryAuthority.routeRead` when Discovery is authoritative, else R2; `:1046-1057`). **Watchlist films:** see the next row. No blanket canonical poster overlay is applied; `presentSurfaceTitles` overlays titles only | `presentCatalogFilms` reports `catalogPart` `unavailable` when no copy is read | which store serves the copy in production; whether the document's `poster` reaches a response for non-catalog films | read each source through the verdict; per-route check in the live parity step |
| `GET /api/watchlist` | `src/worker.js:3607-3627`: `composeWatchlistRead` `:1841`, `watchlistDiscoveryReadout` `:1881` | members come from the Watchlist D1 snapshot. Only members **added since the stored document or placeholders** are enriched, from `catalogMetadataRead` + `catalogMemberProjectionsFromD1` `:1855-1867`: `enrichment` keeps every field of the decided Film except `id`, `title`, `url`, `shows`, so a canonical `poster` is carried only for those members and only on a `found` verdict. Other members keep the stored document value. | a refusal or temporary failure leaves the member unknown (`catch` clears identity and enrichment) | how many members take each branch | decide per branch; not a blanket cutover |
| `catalogMetadataFromD1` | `src/canonical-catalog-reader.js:1096` | D1 `film_metadata.poster` by canonical id (`META_SQL` `:1033`) | no row gives `poster:null`; claim conflict gives `identityBlocked:true, poster:null`; read failure throws | none (a reader) | already canonical |
| `catalogMetadataTextByFilmId` | `src/canonical-catalog-reader.js:1191` | D1 `film_metadata.poster` by resolved film ids | `poster: row.poster ?? null`: no typed absence | none | already canonical |
| `GET /api/admin/posters` | `src/admin/posters.js:74-100` | With Discovery on D1: `catalogPosterD1Gate`/`catalogPosterD1Source` `src/discovery.js:595-605` read the `discovery_admission` rows through `DiscoveryAuthority.routeRead`; **no R2 catalog object is read** (`d1Gate.d1`). The R2 `read` of the live copy and the generation copy exists only for the offline stand-in where `DiscoveryAuthority` is absent (the built Worker fails closed, `:589-594`). The **negative index stays R2** (`CATALOG_POSTER_NEGATIVES_KEY`) | any storage failure is `storage_unavailable` 503; a fence mismatch reports `generation_changed`; counts become unknown, never zero | the Discovery marker in production | D1 per-part state replaces the negative index; the R2 read of negatives is removed |
| Admin poster run | `POST /api/enrichment/catalog/posters` → `catalogPosterRun` `src/discovery.js:704`, `src/admin/posters-run.js` | `discovery_admission.poster` (D1) via `applyPosters` `:613`, plus the R2 negatives | terminal set `hydrated, already_present, no_poster_on_tmdb, tmdb_id_mismatch, not_eligible`; transient failures are not stored; `Poster negatives unreadable` is a 503 (`:768`) | n/a | a writer: retired as an authority after every reader moved; **not touched** |
| Admin health | `src/admin/health.js:150-181` | per-film `poster` comes from the **pinned `programme.json`** film (`:173`); poster counts `adminHealthPosters` read the **R2 object** `epgGenerationKey(run,'discovered-films.json')` (`:151`, `:181`); the weekly state `adminHealthCatalogPosters` `:95` reads `CatalogPosterWeekly.readStatus` over the R2 checkpoint and `monitor/state.json` | an unreadable settle is `storage_unavailable` 503; a missing module is `module_unavailable` | whether that generation object exists and is current while Discovery is D1-authoritative | read D1 for both |
| Monitor | `catalogPosterFacts` `src/monitor.js:136`, `:180`; `src/domain/monitor-policy.js`, `monitor-message.js` | `CatalogPosterWeekly.readStatus` over the R2 checkpoint and `monitor/state.json` markers | absent evidence is never healthy | n/a | read D1; no outbox reader |
| Enrichment footer | `posterIntegration` `src/enrichment.js:2467`, `readStatus` call `:2844` | the same checkpoint projection | an unmapped state is `unknown` | n/a | read D1 |
| Public UI | `public/app.js` `filmPosterHTML` `:1608`, `fillFilmPage` `:1610`, card `:1689`; Events type `catalog_posters` `:650`, `:821` | whatever the API returns | an empty poster renders the year placeholder | n/a | none expected; the Events row follows the outbox disposition |
| `discovery_admission.poster` | D1 column written by `applyPosters`; read by Discovery routes and the admin read above | the Discovery admission store | n/a | n/a | retire as an authority after every reader above moved |
| Weekly checkpoint and negatives | `src/catalog-poster-weekly.js` (`CHECKPOINT_KEY`, `OUTBOX_MAX=8`), `epg/catalog-poster-negatives.json` (`src/discovery.js:524-700`) | mutable R2 operational state | see "Limits" | contents and size in production | D1 per-part state; any R2 delete is a separate owner GO |

**Legacy stand-in versus built Worker.** `src/discovery.js:589-594` states that the built Worker always has `DiscoveryAuthority` and never reads the R2 catalog; the R2 branches exist for offline `vm` stand-ins (`tests/catalog-posters.mjs` loads the code that way). A parity row against a stand-in is a statement about code, not about production.

## Reuse audit: what already exists and was not duplicated

- **Value and identity:** the readers above; the ADR 0216 identity verdicts as `src/film-readiness.js` reads them. The verdict consumes the verdict names and resolves nothing.
- **Provenance binding:** `valueDigest`/`normalizeValue` (`src/film-metadata-provenance.js:53`, `:45`), imported, not copied. The binding rule is that of `scalar` in `src/prediction-model-input.js:89-96`: a row's `value_digest` must equal the digest of the stored value, otherwise `provenance_mismatch` and unknown; a row beside a NULL is a mismatch too.
- **Typed absence:** the producer's current-anchor coverage (`typedAbsent` in `src/catalog-enrichment-drain.js:140-160`, ADR 0244 decision 7). It is a closure and is **not exported**, so it is not repeated; the caller passes its result. **There is no `explicitNull` column in `film_metadata_field` (migration 0049)**; the `explicitNull` flag read by `metadataFacts` (`src/domain/film-dimension-parity.js:103`) has no producer in `src/`. An earlier draft of this slice invented such a field; it was removed.
- **Protection:** the writer's lock, `film_metadata_field.tier = 'owner'` plus the `metadata` dimension with `status = 'reviewed'` or `authority = 'owner'` (`src/film-metadata-provenance.js:180`, `:105-110`); a test pins that source text. `released` and `automatic` are not locks.
- **Identity review:** the `film` part row with `status = 'identity_disagreement'` (`src/catalog-enrichment-store.js:57`).
- **Outbox seam:** `src/catalog-poster-events-d1.js` (AIR-788) is already the dormant D1 Event path. Nothing was added to it and no Events lifecycle was chosen.

## The verdict contract (`canonical-poster-verdict/v2`)

Pure. Every fact is passed in its real row shape; a failed read is `{unavailable:true}`; a missing key is a missing read, **never** a successful empty read (a successful read of nothing is explicit: `{row:null}`, `{filmPart:null}`, `{record:null}`).

| Input | Shape |
| --- | --- |
| `identity` | `{verdict}` (ADR 0216) |
| `metadata` | `{row:{poster}}` (the `poster` column must be present; an omitted key is malformed, not a NULL) or `{row:null}` (`film_metadata`) |
| `field` | `{row:{tier,value_digest}}` or `{row:null}` (`film_metadata_field`, poster) |
| `dimension` | `{row:{status,authority}}` (`authority` is NULL or text and must be present) or `{row:null}` (`film_dimension` metadata row, PK `(film_id, dimension)`) |
| `state` | `{filmPart:{status}}` with `active` or `identity_disagreement` only, or `{filmPart:null}` (`catalog_enrichment_state`, PK `(film_id, part, source, slot)` = `(id, 'film', '*', 0)`; migration 0047 CHECK `part <> 'film' OR status IN ('active','identity_disagreement')`) |
| `absence` | `{typed:boolean}` (caller's typed-absence derivation) |
| `negative` | `{record:entry}` or `{record:null}` (legacy index entry for the verified TMDB id) |

| State | When |
| --- | --- |
| `present` | the stored value satisfies the consumers' display predicate (`startsWith('https://')`, **not** URL validation; the legacy predicate is unchanged here). `proof` is `bound` (digest equals the stored value), `unproven` (no row), `mismatch` or `unknown` (row read failed). Display presence is independent of proof and protection. |
| `missing` | typed source absence **and** a raw NULL in an explicitly present `poster` column. A blank or whitespace string is a stored value (`blank_value`, unknown), as in the drain's `fieldOf`; an omitted column is a malformed read. |
| `unknown` | raw NULL, blank, a digest mismatch, a row beside a NULL, a non-displayable or wrong-typed value, any failed or omitted read, identity unavailable or unresolved. Never a fallback. |
| `conflict` / `not_applicable` | identity `conflict`, `unverified` / `absent`, `retired`, `cycle`. |

`protection` is `unlocked` (both reads succeeded, well-formed, neither locks), `protected` (pin or reviewed/owner dimension; a known lock wins over a failed or malformed sibling) or `unknown` (a read failed, a column is omitted or invalid, for example a dimension row without `authority`). `negative` appears only without a displayable value and returns `actionable` **only** from known unlocked protection, a readable Film state with no identity block and explicit negative evidence; a typed block, protection, unreadable state, missing evidence, a malformed entry or a missing clock each give a non-actionable kind. Entries are validated like `catalogPosterNegativesParse` (string timestamps, not coerced numbers). The TTL is the legacy 90 days; no TTL or cutover decision is made.

## Fixtures

`tests/canonical-poster-verdict.mjs` (core suite): (1) 32 verdict rows, including no row, blank and whitespace (also crossed with typed absence true), an omitted poster column, digest mismatch, row beside NULL, every failed or omitted read and every identity verdict; (2) protection: unlocked, released, known NULL and non-owner authority, owner pin, reviewed and owner dimension, omitted or invalid authority, a known lock against a failed sibling read, a field row without its digest; (3) negatives: five valid and thirteen malformed entries compared with the **real** `catalogPosterNegativesParse` and then `catalogPosterVerdict`, plus missing, failed and malformed evidence and clocks; (4) work classification: protected, unknown or unreadable facts never become `actionable`; a Film part is accepted only as no row, `active` or `identity_disagreement` (eleven other statuses, including `complete`, are unreadable); (5) presence parity with `catalogPosterPresent`; (6) the intended divergence from the Finds cache fallback, recorded as unchanged legacy behaviour; (7) dormancy: not in `bundledModules()`, no `src/`, `public/`, `scripts/`, `build.mjs`, `wrangler.*` or `package.json` reference, one allowed import, no `env`, `fetch`, clock, R2, SQL, timer or `await`. The reference check was shown to fail when a `src` file imports the module.

## Bounded, indexed access plan for the cutover

All reads are primary-key reads by canonical `film.id` and need no new index, table or materialization:

| Fact | Read | Exists today |
| --- | --- | --- |
| `metadata` | `film_metadata` by `film_id` (`META_SQL`, `TITLE_READ_CHUNK`) | **yes**, in the readers above |
| `field` | `film_metadata_field` by primary key `(film_id, field='poster')` | read by `readProvenance` (`src/film-metadata-provenance.js:77`, per Film, writer side) and by the model-input snapshot (`src/prediction-model-input.js:234`, a chunked `json_each` shape); **no consumer-side reader returns it for poster**, so the existing value readers do **not** supply it |
| `dimension` | `film_dimension` by primary key `(film_id, dimension='metadata')` | read by the writer snapshot; not by the value readers |
| `state` | `catalog_enrichment_state` by primary key `(film_id, part='film', source='*', slot=0)` | read by `readProvenance` (`:93`) and the producer |
| `absence` | the producer's current-anchor coverage over the Film's `core` rows | **derivation not exported** (`typedAbsent`); until it is, the cutover leaves absence as typed `unknown` |
| `negative` | per-part state (not yet defined) or the R2 index keyed by TMDB id | the R2 index only |

The cutover must add the `field`, `dimension` and `state` reads as additive statements of the same chunked request budget and export (or re-derive under test) the typed-absence derivation. Until then those inputs are passed as unavailable and the verdict stays `unknown`/non-actionable. No external call and no write on a read (ADR 0107).

## Limits of the legacy weekly reporting

- The checkpoint is one R2 object under an ETag compare-and-swap with a bounded outbox of `OUTBOX_MAX = 8` immutable events; an entry is acknowledged only after a visible Event, and a lost put is replayed from the frozen payload without asking TMDB again. A canonical replacement does not carry the frozen payload implicitly.
- The weekly counters (`hydrated`, `noPoster`, `mismatch`) are computed from run outcomes, not from stored Film state, so they are not derivable from `film_metadata` and per-part state afterwards.
- The negatives index is capped at `CATALOG_POSTER_NEGATIVES_MAX = 2000` and keyed by **TMDB id**; per-part state is keyed by `film.id`. A TMDB id shared by several Films or retargeted by a merge has no equivalent in the index.

## Remaining questions and prerequisites, recorded on AIR-816

None is decided here.

1. **Where the canonical negative lives.** ADR 0244 decision 3 names per-part negatives (`no_poster_on_tmdb` with expiry, `tmdb_id_mismatch` without). At `main` `b1c8eee` the producer writes **no** poster-specific negative: the `core` part has `retry_at` and `gaps_json`, no such gap name, and `identity_disagreement` is a generic film-part block. The representation (without a new table, flag or queue) and the migration of R2 entries keyed by TMDB id are open.
2. **Typed absence is not consumable.** `typedAbsent` is internal to the drain. The cutover must export it (or an equivalent under the same tests) and bind it to the poster field; the verdict cannot prove `missing` otherwise.
3. **Consumer-side provenance and protection reads** for poster (`field`, `dimension`, `state`) do not exist; see the access plan.
4. **TTL ownership.** 90 days is a legacy provisional value; a product constraint only by owner decision.
5. **Presence rule.** `usableCoreField('poster')` (`src/film-readiness.js`) accepts any non-blank string, every consumer renders only `https://`. Reconcile before the cutover; the legacy display predicate is unchanged by this slice.
6. **The Finds cache fallback** is a second authority (`metadata_cache`). Removing it changes what the owner sees; needs live parity and an owner decision.
7. **Programme and watchlist.** Establish per route, live, which poster source reaches a response for catalog entries, composed watchlist members and stored-document members.
8. **Outbox.** Either the D1 Event path of `src/catalog-poster-events-d1.js` carries the weekly events (ADR 0240 decision 8, AIR-720 wiring) or the owner drops them; no duplicate event and no reader of the old outbox may remain.
9. **Live parity** for every consumer, with absent and failed reads, is a production read and needs its own authorization.
10. **Prerequisites:** D6 ([AIR-814](https://trello.com/c/qW7SvUlp)) and this delivery. Retirement of `discovery_admission.poster`, the R2 checkpoint and negatives and any object delete need separate owner GOs.

## Commands

```bash
node tests/canonical-poster-verdict.mjs
```
