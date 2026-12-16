# AIR-961: canonical poster readers, dormant preparation (ADR 0244 node D8a-pre)

**Date:** 2026-12-16 (Europe/Madrid). **Card:** [AIR-961](https://trello.com/c/l65BguOr), split out of [AIR-816](https://trello.com/c/xuJ72JqK) (D8a). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted, decision 2 and the D8a row). Prerequisites [AIR-723](https://trello.com/c/wsB3NpHW) (D0) and [AIR-813](https://trello.com/c/ZxwBAs6T) (D5c) are Done. [AIR-814](https://trello.com/c/qW7SvUlp) D6 is **not** required by this delivery and remains a prerequisite of the D8a cutover.
**Code state:** `main` `b1c8eee`. Every `path:line` below is at that commit and is a reading of source, not a claim that the path ran in production.
**Kind:** offline only. Source reading, the real legacy functions loaded in a `vm` (as `tests/catalog-posters.mjs` does) and one new pure module. No production read or census, no Worker, D1, R2, TMDB or Cloudflare call, no migration, no flag, no Task, no write. **There is no live parity claim and no reader was switched.**

## Verdict

| Question | Result |
| --- | --- |
| Do ready canonical poster adapters already exist? | **Partly.** Canonical *value* readers exist and are bounded and indexed by canonical `film.id` (`catalogMetadataFromD1` / `catalogMetadataTextByFilmId`, `META_SQL` at `src/canonical-catalog-reader.js:1033`, the page read at `:103`). What did **not** exist is one typed verdict that separates present, proven missing, unknown and conflict, and a contract for the poster negatives. Only that gap was delivered. |
| What was delivered? | `src/canonical-poster-verdict.js` (dormant, pure), `tests/canonical-poster-verdict.mjs` (parity and regression fixtures), this inventory. |
| Is the delivered code reachable? | **No.** Not in the Worker script, mentioned by no source, route, Workflow, cron or script; asserted by the test (section 5 of the file). |
| Is any old path changed? | **No.** `src/discovery.js`, `src/worker.js`, `src/catalog-poster-weekly.js`, `src/catalog-poster-events-d1.js`, `src/admin/*`, `src/monitor.js`, `src/enrichment.js`, `public/*`, R2 keys and every API are unchanged by this PR; the diff touches no file of them. |
| Does it need D6 Done? | No. It reads nothing and writes nothing; it compiles and runs against today's schema, which already has every table it describes. |

## Per-consumer inventory (the D0 list, brought to actual code)

"Authority today" is what the consumer reads **now**. "Cutover (AIR-816)" is the work that stays on AIR-816 after D6 and live parity; this card does none of it.

| Consumer | Where | Authority today | Handling of absence and failure today | Cutover (AIR-816) |
| --- | --- | --- | --- | --- |
| Finds / available catalog (`posterFor`) | `catalogPosters` `src/worker.js:457`, used by `catalogAvailable` `:631`, `:658` | the catalog record's own `poster`, hydrated from D1 `film_metadata` by `findsHydratedRecords` (`:355-361`), **then a fallback** to the Letterboxd metadata cache (`:467-473`) | missing is `{poster:null, source:null}`; two disagreeing cache records for one TMDB id yield no poster; the fallback is a second authority | read the verdict; drop the cache fallback only after parity (a visible product change, owner decision) |
| Film page | `catalogFilmPage` `src/worker.js:696-708` | same `catalogPosters(metadata)(film)` | same | same |
| `catalogMetadataFromD1` | `src/canonical-catalog-reader.js:1096` | D1 `film_metadata.poster` by canonical id | no row gives `poster:null`; an identity claim conflict gives `identityBlocked:true, poster:null`; a read failure throws `canonical_read_unavailable` | already canonical; maps onto `unknown` / `conflict` of the verdict |
| `catalogMetadataTextByFilmId` | `src/canonical-catalog-reader.js:1191` | D1 `film_metadata.poster` by resolved film ids | `poster: row.poster ?? null` (no typed absence) | already canonical |
| `/api/programme`, `/api/watchlist` composition | `src/worker.js:322-360` (identity resolution, `findsHydratedRecords`) | consumer ids are identity-resolved in one pass and the D1 text of the resolved Film overwrites `poster` (`findsHydratedRecords`, `:355-361`); the record is kept unchanged when no D1 text is found | **not established by this reading** whether a poster carried by the stored document still reaches a response on these two routes | establish per route during the live parity step; no change here |
| `GET /api/admin/posters` | `src/admin/posters.js` | R2 discovered-films catalog copies and the R2 negative index | `Poster negatives unreadable` is a 503, never an empty queue | read D1 per-part state and `film_metadata`; remove the R2 index reader |
| Admin poster run (`POST /api/enrichment/catalog/posters`) | `src/admin/posters-run.js`, `catalogPosterRun` `src/discovery.js:704` | `discovery_admission.poster` plus R2 negatives | terminal set `hydrated, already_present, no_poster_on_tmdb, tmdb_id_mismatch, not_eligible` (`discovery.js:552`, `posters-run.js:20`); transient failures are not stored | retired as a poster authority (ADR 0244); the run itself is a writer and is **not** touched here |
| Admin health | `adminHealthPosters` `src/admin/health.js:181`, `adminHealthCatalogPosters` `:95` | R2 catalog copy counts and `CatalogPosterWeekly.readStatus` over the R2 checkpoint | `module_unavailable` / `unknown` states | read D1 |
| Monitor | `catalogPosterFacts` `src/monitor.js:136`, `:180`; `src/domain/monitor-policy.js`, `monitor-message.js` | R2 checkpoint and `monitor/state.json` markers | absent evidence is never healthy | read D1; no outbox reader |
| Enrichment footer | `posterIntegration` `src/enrichment.js:2467`, `readStatus` call `:2844` | the same checkpoint projection | unmapped state is `unknown` | read D1 |
| Public UI | `public/app.js` `filmPosterHTML` `:1608`, `fillFilmPage` `:1610`, card `:1689`, events type `catalog_posters` `:650`, `:821` | whatever the API returns (`film.poster`) | an empty poster renders the year placeholder | no UI change expected; the Events row follows the outbox disposition |
| `discovery_admission.poster` | D1 column written by `applyPosters` (`src/discovery.js:613`) and read by Discovery | the legacy poster store | n/a | retire as authority after every reader above is cut over |
| Weekly checkpoint and negatives | `src/catalog-poster-weekly.js` (`CHECKPOINT_KEY`, `OUTBOX_MAX=8`), `epg/catalog-poster-negatives.json` (`discovery.js:530-690`) | mutable R2 operational state | see "Negatives" | D1 per-part state; delete only by a separate owner GO |

## Reuse audit: what already exists and was not duplicated

- **Value and identity:** the canonical readers above, the ADR 0216 identity verdicts (`found`, `redirected`, `absent`, `retired`, `conflict`, `unverified`, `cycle`, `unavailable`) read by `src/film-readiness.js` and `src/domain/film-dimension-parity.js`. The new verdict consumes those verdict names as they are; it resolves nothing.
- **Proof of absence:** `metadataFacts` (`src/domain/film-dimension-parity.js:98-107`) already treats a raw NULL as `unknown` and only explicit-null provenance (`film_metadata_field`) as `absent`. The new verdict applies the same rule to the poster.
- **Owner lock:** `film_metadata_field.tier = 'owner'` (`migrations/0049_film_metadata_provenance.sql:62`). The verdict reports `locked` and never decides a write.
- **Identity review:** the `film` part row of `catalog_enrichment_state` with `status = 'identity_disagreement'` (`src/catalog-enrichment-store.js:57`, `src/catalog-enrichment-producer.js:188`).
- **Outbox seam:** `src/catalog-poster-events-d1.js` (AIR-788) is already the dormant D1 Event path for the weekly outbox. Nothing was added to it and no Events lifecycle was chosen or implemented here.

## The verdict contract

`canonicalPosterVerdict({identity, metadata, provenance, state, negative, nowMs})` is pure: every fact is passed in, and a failed read is passed as `{unavailable:true}`, never thrown into a default.

| State | When | Value |
| --- | --- | --- |
| `present` | a stored `https://` poster for a resolved Film (the one URL shape any consumer renders, `storedPoster` / `catalogPosterPresent`); `locked` under an owner tier | the URL |
| `missing` | explicit-null provenance only | none |
| `unknown` | raw NULL, empty string, a stored value that is not an `https` URL, wrong type, no metadata row, any unavailable read, identity unavailable or unresolved | none, **never** a fallback |
| `conflict` | identity `conflict` or `unverified` | none (as `identityBlocked` of the legacy reader) |
| `not_applicable` | identity `absent`, `retired` or `cycle` | none |

The `negative` field (only without a usable value) carries `actionable`, `no_poster_held` with `nextCheckAt`, `identity_review` or `unreadable`. Rules proved against the real legacy `catalogPosterVerdict`:

- `no_poster_on_tmdb` is held until `nextCheckAt` (90 days after `checkedAt`) and becomes actionable at the exact boundary; `tmdb_id_mismatch` has no TTL and is never actionable.
- An unreadable negative, a missing clock or a failed `film` state read is `unreadable`, **never** `actionable` (the legacy queue refuses to proceed on an unreadable index).
- The typed `identity_disagreement` of the `film` part wins over a TTL negative. A stored poster is **kept** (`present`, `identityReview:true`), as the legacy index only ever concerns a Film without a poster.

## Parity and regression fixtures

`tests/canonical-poster-verdict.mjs` (core suite). Sections: (1) 21 verdict rows over present, missing, unknown, conflict and not applicable, including redirects, owner locks, raw NULL, non-`https` values and every failed read; (2) negative parity against the REAL `catalogPosterVerdict` for no record, held, expired, exact boundary and mismatch, plus unreadable shapes; (3) presence parity with the REAL `catalogPosterPresent` over ten values; (4) the intended divergence from the Finds cache fallback, with the legacy fallback recorded as unchanged; (5) dormancy: not in `bundledModules()`, mentioned by no `src/`, `public/`, `scripts/`, `build.mjs`, `wrangler.*` or `package.json` file, and no import, `env`, `fetch`, clock, R2, SQL or timer token in the module code. A change of the legacy semantics makes section 2 or 3 fail, which is the regression anchor for the cutover.

## Bounded, indexed access plan for the cutover

Per Film, keyed by canonical `film.id`, all existing primary-key reads, no new index, table or materialization:

1. `film_metadata` by `film_id` (the existing `META_SQL`, `TITLE_READ_CHUNK` chunks, at most `TITLE_READ_MAX_FILMS` ids a request);
2. `film_metadata_field` by `(film_id, field='poster')`, primary key, for `tier` and explicit-null;
3. `catalog_enrichment_state` by `(film_id, part='film')`, primary key, for `identity_disagreement`.

Reads (2) and (3) join the same chunked `json_each(?)` shape as `META_SQL`; they are additive statements of the same request budget. Reads that fail are passed as `unavailable`. The identity step is the existing one-resolution-per-request `resolvedFilmIds` map. No external call and no write on a read (ADR 0107).

## Limits of the legacy weekly reporting

- The checkpoint is **one R2 object** under an ETag compare-and-swap with a bounded outbox of `OUTBOX_MAX = 8` immutable events; an entry is only acknowledged after a visible Event, and a lost put is replayed from the frozen payload without asking TMDB again. A canonical replacement cannot carry the frozen payload implicitly: the cutover must either keep an equivalent durable witness or take the owner's explicit disposition.
- Weekly summary counters (`hydrated`, `noPoster`, `mismatch`) are computed from the run outcomes, not from stored Film state. They are not derivable from `film_metadata` and per-part state after the fact.
- The negatives index is capped at `CATALOG_POSTER_NEGATIVES_MAX = 2000` ids and keyed by **TMDB id**, not by Film; D1 per-part state is keyed by `film.id`. A TMDB id shared by several Films or retargeted by a merge has no equivalent in the index.

## Remaining questions and prerequisites, recorded on AIR-816

These are exactly what this card could not settle offline. None is decided here.

1. **Where the canonical negative lives.** ADR 0244 decision 3 names per-part negatives (`no_poster_on_tmdb` with expiry, `tmdb_id_mismatch` without). At `main` `b1c8eee` the producer writes **no** poster-specific negative: `catalog_enrichment_state` carries `retry_at` and `gaps_json` on the `core` part but no `no_poster_on_tmdb` gap name, and `identity_disagreement` is a generic film-part block. The cutover must choose the representation (a typed gap with `retry_at`, or another existing per-part field) **without** a new table, flag or queue, and migrate the R2 entries keyed by TMDB id to it. The verdict already takes the negative in either the legacy shape or a typed equivalent.
2. **TTL ownership.** 90 days is a legacy provisional value; whether it is a product constraint is an owner decision, not a technical default.
3. **Presence rule.** `usableCoreField('poster')` in `src/film-readiness.js` accepts any non-blank string, while every consumer renders only `https://`. The verdict follows the consumers and reports a non-`https` stored value as `unknown`. Readiness and the verdict must be reconciled before the cutover.
4. **The Finds cache fallback.** It is a second authority (`metadata_cache` source). Removing it changes what the owner sees for Films whose canonical poster is empty; needs live parity and an owner decision.
5. **Outbox.** Either the D1 Event path of `src/catalog-poster-events-d1.js` carries the weekly events (ADR 0240 decision 8, AIR-720 wiring) or the owner drops them; no duplicate event and no reader of the old outbox may remain.
6. **Live parity.** Count and sample comparison of legacy against canonical for every consumer above, with absent and failed reads, is a production read and needs its own authorization. Nothing in this PR substitutes for it.
7. **Prerequisites of the cutover:** D6 ([AIR-814](https://trello.com/c/qW7SvUlp)) and this delivery. Retirement of `discovery_admission.poster`, the R2 checkpoint and negatives, and any object delete need separate owner GOs.

## Commands

```bash
node tests/canonical-poster-verdict.mjs
```
