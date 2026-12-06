# AIR-829: Personal and Letterboxd domain inventory, transaction matrix and offline feasibility

[AIR-829](https://trello.com/c/cBHFpMrP) · 5 December 2026 · code inspection pinned to `main` `6ae7759bb72063635e2206db2c39196c29558fc4` (the first pass was read at `1f76084`; the diff between the two touches only film search, the canonical read model and title policy, no Personal, Letterboxd or Ratings file).

This report is **historical evidence for the pinned commit**. It is offline code inspection plus one synthetic in-memory SQLite harness. No production system, database, bucket, flag, Task or Access setting was read or changed, no upstream request was made, and no migration was applied anywhere. Every statement about *current production state* is copied from repository documents or marked "live state unobserved"; none is a live readback. It supports [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) and is not a conformance claim.

Line anchors (`path:line`) were read at the pinned commit. A leading `~` marks an anchor that was read from a truncated view and is approximate. **UNVERIFIED** means the body was not read. Tests were read at header level only and were **not run**; the per-assertion mapping from a test to a contract is therefore not established.

References: [AIR-749 audit](air-749-d1-native-architecture-audit-2026-12-04.md) (rows L1 to L10), [ADR 0237](../../adr/0237-d1-native-target-architecture.md), [ADR 0023](../../adr/0023-letterboxd-user-facts.md), [ADR 0067](../../adr/0067-diary-recent-window.md), [ADR 0084](../../adr/0084-d1-authoritative-ratings.md), [ADR 0222](../../adr/0222-letterboxd-import-coordination-documents-in-d1.md).

## 1. Result in six lines

1. All mutable personal JSON is one table, `ratings_document(key, part, body, etag)`, in 60 000-byte parts (`src/ratings-d1.js:15`). Every read assembles and verifies all parts. Every write deletes and re-inserts all parts in one batch (`putOwned`, `casOwned`).
2. Every fenced write also executes `UPDATE ratings_domain_authority SET generation=generation+1` (`src/ratings-d1.js:208`), so every Personal writer serializes on one shared row.
3. Facts are keyed by `tmdb-<n>` or `lb-<lid>` (`factKeyFor`, `src/letterboxd-facts.js:17`) and reached through the `links.json` alias map. The canonical `film.id` appears nowhere in the Personal store (INV-4 not met).
4. The one real atomic unit is a fact record plus its `ratings_view` alias rows (`casOwned`, `viewWrites`). Everything else is a sequence of separate commits that relies on replay.
5. The production Film Page emits `watched:false` for a missing, NULL or unknown value (`src/worker.js:545`, `:566`); `tests/catalog-film.mjs:166` pins `[5,false]`. Three-valued handling exists only in the inert aggregate seam.
6. The relational model of ADR 0246 is feasible offline: the twenty-six scenarios of section 8 pass (floor materialization, retention-based ever-listed evidence, rule-based conflict classification, guards across a mixed state, reversible merge and split included) and every per-Film read is an indexed search (section 8.2). This proves the relational mechanics around the retained comparator on a synthetic schema. It does not prove production sizes, D1 batch limits, concurrent connections or consumer behavior.

## 2. Storage units: actual owner, writer, readers, authority, target and exit

`d1/open` = the unit is served only while marker `ratings_domain_authority` is `d1` and `cutover` `open` (ADR 0084 decision 3, ADR 0162). Live marker values are unobserved.

| Unit | Actual writer (anchor) | Actual readers | Authority and fence | Target (ADR 0246) | Transition and exit |
| --- | --- | --- | --- | --- | --- |
| `facts/links.json` (alias index) | `linkFilm` `:192`, `linkAttachedPair` `:219`, `applyDiaryEvidence` `:541`, `linkTmdbOnly` `:591`, `linkLidOnly` `:283`, `commitBaselineChunk` `:965` (`src/letterboxd-facts.js`) | `readJSON(links)` at `:288`, `:293`, `:438`, `:472`, `:586`, `:665`, `:681`, `:788`, `:1001`; history readers | whole-document CAS, 5 attempts; d1/open | Retired as an identity index. Verified claims live in the Film domain (`film_external_id`); legacy keys become `personal_lineage` rows | Stage A. Exit: zero runtime readers of `links.json`; lineage rows are read only by reconciliation tooling |
| `facts/conflicts.json` | `noteConflict` `:422` (called `:428`, `:552`, `:809`, `:1002`, `:1035`) | none found in `src` | casOwned; unbounded map | Typed conflict rows only where a conflict is a domain fact; otherwise retired | Stage A. Write-only today: retire after proof of no reader in `scripts/` and Admin |
| `facts/films/<factKey>.json` (fact record) | `recordObservations` `:345` (callers `recordFilmFacts` `:491`, `applyDiaryEvidence` `:533`, `recordOwnerWatchedMark` `:599`, scan appliers `:433`/`:467`, `commitBaselineChunk` `:965`, `markInferredPair` `:329`, `completeAttachedLink`/`reprojectDiaryFilm` `:249`/`:817`) | `readJSON(recordKey())` at `:259`, `:297`, `:348`, `:602`, `:686`, `:792`, `:820`, `:1089`; film aggregate; film history | one document per film: `watched`, `rating`, `watchlist` observations plus `ratingHistory`; CAS plus `viewWrites` in one batch | `personal_fact` rows (one per film and kind) plus `personal_fact_history` | Stage A. Exit: baseline parity, then documents frozen as evidence |
| `ratings_view` | `viewWrites` inside `casOwned`; `projectView` `src/ratings-d1.js:~349` (separate batch, no record-version assertion) | `overlayView` keyset pages of 300, throws `ratings_domain_unavailable` above 20 000 rows (`:18-21`, `:359-366`); `viewItems`; film aggregate SQL; `canonical-letterboxd-claim.js:118` | alias-keyed projection; `fact_key` index from migration 0055 | Retired. Current fact rows are the authority; no alias projection | Stage A. Exit: no caller of `derivedViewIndex({ratingsOnly})`, `overlayView` removed |
| `scans/films-list.json`, `scans/watchlist.json` (+ pending) | `stagedScan`/`finishStage` `:396-413`; `applyWatchlistScan` `:467` (from `src/worker.js:1538`, `:1549`); `applyFilmsListScan` `:433` | same readers; `summaryObservations` floors `:112` | staged publication keyed by `scanId`; newer scan replaces only if `observedAt` is greater | Scan summaries kept as floor rows (data only). Watchlist facts leave Personal (ADR 0186 owns membership) | Stage A. `applyFilmsListScan` is defined and exported with no production caller (`grep`); retire the writer after live proof that no producer exists |
| `scans/diary-identity.json` | `updateDiaryIdentity` `:858`, `ownerAction` `:907`, `admitDiaryFilm` | `readDiaryIdentity(Versioned)` `:842-846` | CAS; 200 entries plus 2000 backlog; `reservationGuard` uses `instr` over its `ratings_document` rows | `personal_diary_identity` rows with a direct reservation predicate | Stage C (must stay SQL-visible: `reservationGuard`; commits with Watchlist ledger statements) |
| `diary/history.json` | `syncHistory` `src/letterboxd-diary.js:~255` through `mergeStoredJSON` (`src/enrichment.js:417`) | `readHistory` `~297`; `src/enrichment.js:4859-4871` reads up to 8 MB per history request | whole-history CAS per Diary page; unbounded map | `personal_viewing` rows | Stage B. Facts do **not** derive from history today (the history argument of `ratingEvidence` is unused), so ordering is by replay, not by one transaction |
| `diary/state.json` (cursor) | `commitCursor` `~209` → `putCursor` | `readCursor` `:201` | merge-form cursor only (schemaVersion 2) | one `personal_diary_cursor` row | Stage B; cursor stays last in the page chain |
| `enrichment/removal-rating-lookups.json` | `src/letterboxd-ratings.js` `removalPhase` `:434-520`, `diaryPhase` `~410`, `settleRemovalRefs` `:717`; `enqueueRemovalRefs` `src/enrichment.js:617-622` | `loadJSON(REMOVAL_LOOKUP_KEY)` `~555` | whole-doc CAS per claim, outcome, settle, prune; finished entries capped at 100, pending uncapped, ≤20 refs per entry; holds a **copied** `rating` | `personal_removal_lookup` rows; an outcome is an observation through the one fact writer, not a stored copy | Stage B. Pending entries migrate; terminal entries become already-applied observations or baseline evidence |
| `ratings/run.json`, `executor.json`, `orchestration.json` | `src/letterboxd-ratings.js:189`, `:222`; `src/ratings-orchestration.js:~60-110`, `~125` | `readRun`, `readMode`, MCP `ratings_sync_status` | leased CAS; `ratingsFence` asserts executor mode and revision inside every fenced fact batch | control rows (`run`, `mode`), lease semantics unchanged | Stage C. `orchestration.json` is mostly vestigial |
| `ratings/migration.json` | none | none | listed only in the whitelist (`src/ratings-d1.js:30`) and a test fixture | dropped | Dead key. Retire the whitelist entry after live proof that no row is held |
| `imports/<sha>/rated-candidates.json`, `chunks/<n>.{intent,receipt,candidates}.json`, `documents-manifest.json` | `src/letterboxd-rated-candidates.js`, `commitBaselineChunk`, `src/letterboxd-admission-documents.js:67-90` | readers in the same modules; `documents-manifest.json` is re-read on every document operation (`:61`, `:68`, `:96`) | ADR 0222: terminal disposition = document CAS + marker assertion + manifest assertion + operation-key history guard in one batch; 4 000 000-byte cap | `personal_rated_candidate`, `personal_import_chunk` rows | Stage C. The terminal-disposition obligations are retained, the mechanism changes |
| Admission coordinator, `canonical_write_receipt`, `lid_recheck_intent`, `watchlist_admission_pending` | `src/letterboxd-admission-d1.js:56-62`, `src/receipt-operation-key.js`, `src/letterboxd-lid-attach.js` | same | partial unique index: one unresolved receipt per key; history cap 100 | unchanged: these are Film-identity and Watchlist control, already relational | none (consumed interfaces) |
| `letterboxd_sync_mode`, `letterboxd_slot`, slot events, `upstream_cooldown`, `watchlist_*` control | `src/letterboxd-sync.js`, `src/watchlist-d1.js` | same | each with its own fence | unchanged: already relational control | none |
| `started_mark` (+ authority, cas) | `src/started-d1.js:~108`, route `src/worker.js:1255-1310` | `readMark`, `listStartedIds` | per-row `rev` CAS; keyed by the stored film id | out of scope (own domain) | none |
| `owner_review_*` | `src/owner-review-d1.js:230` | `readDocument` `:112` | generation CAS | out of scope: localization, carries no ratings | none |
| R2 `letterboxd/admissions/verified-films.json`, `imports/registry.json`, raw archive evidence, `admin/actions/letterboxd_*` | frozen / droppable / immutable / owner-action ledger | status and identity-work readers | ADR 0222 decision 3 | evidence retained; see ADR 0246 decision 9 | immutable evidence kept, receipts get a stated retention rule |
| `film_external_id`, schema v1 `actual_rating`, R2 `enrichment/films/*/actual.json`, `src/ratings-seed.js` | Film domain; offline harness only; skipped once the marker is ready; empty stub | claim planner, aggregate; offline scripts; `src/enrichment.js:780`; footer, Finds overlay | n/a | `film_external_id` consumed, the others retired | v1 `actual_rating` has no Worker import (offline scripts only); `actual.json` write is a no-op when ratings are ready, the read remains; `ratings-seed.js` is a live-but-empty stub |

## 3. Writer, effect and transaction matrix

`ONE batch` = one D1 transaction. `SEQ` = separate commits with a replay or intent mechanism between them.

| Writer | Trigger | Reads / writes | Atomicity | Fences | Failure window |
| --- | --- | --- | --- | --- | --- |
| `recordFilmFacts`, owner rating `PUT /api/enrichment/actual-ratings` (`src/enrichment.js:5023`, ≤100 items) | route | `links.json`, fact record + view rows, projection | SEQ ×3 (links, record+view, projection) plus `conflicts.json` on conflict | marker; `ratingsFence` | links written, record not: replay converges |
| `recordOwnerWatchedMark` (`:599`, route `src/worker.js:837`) | `POST /api/catalog/watched` | link (TMDB only), record + view, projection | SEQ ×3 | marker | same; the only writer of `watched:false` |
| `applyWatchlistScan` (`:467`) | EPG commit, `src/worker.js:1538` | staged pending → per-film link and record commits → summary → pending done | staged, crash-resumable by `scanId`; no cross-film atomicity | marker; epoch | partial scan visible until completion |
| Diary page (`applyDiaryEvidence` `:533`, history merge, cursor) | Ratings run, page 1 only (ADR 0067) | history merge → plan on `run.json` → links CAS → per-film record + view → projection → identity and bridge → removal resolve → page checkpoint → cursor | SEQ chain; **cursor last**; history failure aborts the page before facts | `ratingsFence` | by design relies on idempotent replay |
| `commitBaselineChunk` | owner archive apply | intent → per-item guarded link and facts → projection → read-back → receipt in one batch with terminal guards → claims | facts are **not** atomic with the receipt; guards are assertions | admission guards | replay by intent, receipt is the terminal assertion |
| `linkAttachedPair`, `completeAttachedLink` | admission | `links.json` + caller guard and intent; record + two view rows + links fence | ONE batch each | links-doc version fence | none |
| Removal queue (claim, outcome, settle) | Ratings run `removalPhase` | whole queue document, intents on `run.json`, R2 event patches | whole-doc CAS each; not atomic across stores | marker | the queue and events hold extra rating copies |
| Watchlist effects `scan_facts`, `retention`, `removal_enqueue`, optional `membership` | drained after publish, strict version then effect order | see section 4 | each idempotent; `removal_enqueue` = queue commit + `supersedeAdmissions` (two commits) | receipt keys | an unchanged list is refused while effects are pending |

The only batches that couple several writes are: fact record + view rows; `linkAttachedPair`; `completeAttachedLink`; the import receipt with its terminal guards; `ownerAction` (diary-identity document + Watchlist ledger rows); and any effect with the reservation, admission or epoch guards it asserts.

### 3.1 Comparator and fact semantics as implemented

Order of two observations of one fact (`src/letterboxd-facts.js:53-87`): `observedAt`, then source rank (owner 4, films list 3, film page and watchlist 2, export and diary 1), then the diary `ingestedAt` only when both are `letterboxd_diary` ([ADR 0067](../../adr/0067-diary-recent-window.md)), then `observationId`. `observationId` excludes `ingestedAt` and `effectiveOn`; `effectiveOn` is stored and never compared or projected. A same-value newer observation replaces the fact and appends no history. History gets an entry only on the first observation or an effective change; A→B→A appends a new `changed` entry. `rolled_back` is read-only legacy. Only the films-list floor matters; the watchlist floor has no writer that writes it alongside watched or rating.

Proof by source: owner rating (including `null`); owner watched mark (the only `watched:false`); Diary: `watched:true` always and a numeric rating only (the first rated row of the latest day on page 1), never null or false; film page: `watched:true` plus a numeric rating, not-rated and 404 write nothing; export: `watched:true`, rating possibly null, `watchlist:true`; films-list scan: watched plus a rating possibly null (no production caller); watchlist scan: `watchlist` only, departed films `false` computed from the `ratings_view` overlay.

### 3.2 Guards that ride in a Ratings D1 batch (decides where a stage may be cut)

Every batch built by `writeStatements`/`casOwned`/`putOwned` (`src/ratings-d1.js`) carries: the marker assertion (`FENCE_SQL`, `ratings_domain_authority` `mode='d1' AND cutover='open'`); `epochFence(env)` = `epochFenceBase` (a caller-supplied sync-epoch guard `ratingsFence.guard`, or the executor mode document etag with `letterboxdRevision` and `watchlistGuard`) plus `effectGuardStatements` (the reservation of a Diary identity effect: `instr` over `ratings_document` rows, shape pinned by `RESERVATION_SQL`) plus `admissionGuardStatements` (operation-history and owned-attempt assertions over `film_person_cas` and `canonical_write_receipt`, shape pinned by `ADMISSION_GUARD`, at most 64); the caller's `extra` statements (for a fact record, the `ratings_view` rows from `viewWrites`); and the generation bump. Callers: `fencedEnv` (`src/letterboxd-sync.js:70`, every Letterboxd Sync step), the reservation env (`src/letterboxd-diary-identity.js:213`), the `admissionGuards` of `commitBaselineChunk` (`src/letterboxd-facts.js:1012`, `:1045`, `:1062`, `:1063`) and the legacy executor fence (`src/letterboxd-ratings.js:590`, `src/ratings-orchestration.js:158`). Consequences for ADR 0246: the new fact batch builder must accept the same exact shapes; the reservation guard reads the Diary-identity document until its stage flips; and a stage flip must exclude a stale legacy writer by a slice fence shipped before the flip, because the global marker cannot be flipped per slice without refusing the legacy writers of the slices still in documents.

### 3.3 Consumers of `ratings_domain_authority.generation`

The generation is read or asserted by `src/canonical-letterboxd-claim.js:38`, `:142` and `src/letterboxd-claim-backfill.js:33`, `:65` (a claim write pinned to the generation it observed), `src/film-aggregate.js:133`, `:149` (head and after probes: rows, mode, cutover, generation around a multi-statement read), `src/worker.js:2826`, `:2859` (status and a combined expression pinned with the Watchlist generation), `src/ratings-d1.js:140-145`, `:448`, `:461` (ZIP preview fence, document listing, route head), `scripts/letterboxd-claim-historical-production.mjs:265`, `:288`, `scripts/discovery-production.mjs:166` and `scripts/watchlist-bootstrap-production.mjs:61`. The claim planner also reads the `ratings_view` `fact_key` index (`src/canonical-letterboxd-claim.js:118`, migration 0055). These are the consumers that need the old control generation, or a replacement, until their own exit.

## 4. Watchlist sync to Personal causal chain

Atomic with the publish: pointer CAS, snapshot header and members, change rows, effect rows and ledger rows, in one fenced batch (`src/watchlist-d1.js:354-451`). Drained afterwards in strict version-then-effect order: `scan_facts` (receipt `facts:<scanId>`), `retention` (`retention:<scanId>:<n>`, cursor in the effect row), `removal_enqueue` (`removal:<scanId>:<n>`, held until the slot Event reference exists), optional `membership`. `completeEffect` advances `effects_drained_version` in the same batch. The base three effects have no attempt cap, so a stuck effect blocks later scans by design (`src/letterboxd-sync-watchlist.js:107`). `scan_facts` writes Personal watchlist facts and links (`facts.applyWatchlistScan`) and is drained **before** admission (`src/letterboxd-sync-watchlist.js:120`) because the Diary identity check needs `own.factKey` (`src/letterboxd-diary-identity.js:463`); its retirement therefore depends on the ADR 0241 S5a handoff, not on Stage A. `retention` is **not** a Personal effect: it writes the Film-domain `film_retention` through the rated-admission producer (ADR 0086, 0173: state-start `observed_at`, scan watermark, durable cursor). `retentionPlanFromRow` (`src/canonical-rated-admission-producer.js:92`) returns stale or no-op for an observation older than the newest admitted scan, and `retainFilm` (`src/film-admission.js:301`) rechecks the watermark in its batch, so retention cannot carry history and refuses a historical observation by design. A step skipped as `writer_closed` still completes with a terminal receipt and writes nothing, and no backfill was found (UNVERIFIED). `pruneSnapshots` deletes old snapshot change, member and effect rows (`src/watchlist-d1.js`), so neither the change journal nor `film_retention` is durable ever-listed evidence. `watchlist_admission_pending` is durable (never deleted; `publishSnapshot` inserts every added LID, `src/watchlist-d1.js`, settle, dismiss and supersede change state only) but is source work state (ADR 0241) with mutable first-seen fields, so it is a seed witness read once, not a runtime dependency and not a timestamp source. ADR 0246 decision 7.1 therefore proposes set-once Watchlist listing evidence by raw source key (first recorded witness, time may be unknown), captured by a set-based statement in the promotion batch and seeded, caught up and sealed before the Stage A flip. Harness S23 to S26 exercise the design.

## 5. Control state: persisted or derivable

Persisted by necessity: the sync mode, epoch and drain row; slot rows and the two outbox rows per slot; the Watchlist pointer, effect journal and admission ledger; the shared Diary check entry; `upstream_cooldown`; receipts (never deleted, `src/canonical-receipts.js:36`); the retention watermark; removal queue entries; rated-candidate row states; `lid_recheck_intent`; the Ratings run lease. Derivable or progress-only: slot and instance ids, `checkpoint.cursor`, the retention cursor, slot health, the `admittedMovieIds` table scan (replaceable by an indexed lookup). `effects_drained_version` is derivable from the effect journal and kept deliberately as a guard predicate. Slot rows are never pruned (no `DELETE` in `src`).

Attempt budgets: Diary identity cap 6 (`src/letterboxd-diary-identity.js:14`), rated candidates cap 6 (`src/letterboxd-rated-candidates.js:334`), receipt write attempts 5 (`src/canonical-receipts.js:49`, counts D1 write attempts, not upstream answers). The only coupling is the Watchlist ledger copying the Diary count with `max(outcome.attempts, row.attempts)` (`src/letterboxd-sync-admission.js:108`). Transient upstream answers cost no attempt (`classify`/`record`, `letterboxd-diary-identity.js:27-38`, `:224-237`; typed refusals map to `not_now`, `:47`; candidates park on transport stops, `letterboxd-rated-candidates.js:967-1010`); only a `gone` or `definite` answer charges one. Other caps: removal lookups 3, membership effect 6, handoff 12, slot 5 consecutive and 12 total. Whether the budgets are asserted together by any test is UNVERIFIED.

## 6. The ADR 0222 cutover mechanism, as a template

Marker chain `r2` → `closed` → `d1` (plus `closed` → `r2`) with a generation counter. Pure `planImport` over a frozen inventory with a digest per document; create-only import; `documents-manifest.json` written last; `verifyParity` in both directions; `rollbackImport` before the flip only. `d1` readers require a complete manifest, so a missing key is never an absence. Operator `scripts/letterboxd-admission-cutover-production.mjs` (`status`, `parity`, `close`, `import`, `flip`, `reopen`, `rollback-import`): each write needs `--confirm` and pins (generation, manifest digest, freeze pin, digest of the operator's own bytes); it never retries or repairs. The flip is one fenced batch (marker, freeze assertions, exact-set document fence, no open receipts, other authorities open); after the flip there is no rollback, only roll-forward. Case-specific, not to be copied blindly: the freeze audit against `film_rated_admission`, the catalog-enrichment prerequisite, the Diary-queue blockers, and the document-key cohort (a Personal cut set needs its own row-level freeze predicate). Which writers read the marker as the last awaited step before an R2 PUT: `src/letterboxd-facts.js:173-184`, `src/letterboxd-rated-candidates.js:41`, `:73`, `src/admin/letterboxd-archive-apply.js:485`, `src/owner-review-d1.js:216-222`. Still writing R2 with no marker guard (live state unobserved): slot Events, owner-action receipts under `admin/actions/letterboxd_archive_apply/v1/` and `letterboxd_identity_retry/v1/` (no retention found), raw archive evidence, the frozen `verified-films.json`, the root Watchlist mirror, and two Ratings-not-owned fallbacks (`src/enrichment.js:422-428`, `src/letterboxd-diary.js:204-207`).

## 7. Consumers: the predicates as coded (before)

"Consumed" = `watched===true || actualRating != null`.

| # | Surface | Anchor | Predicate as coded | Missing fact | Unknown, partial, conflict, unavailable |
| --- | --- | --- | --- | --- | --- |
| 1 | Main viewing filter «Новые/Пересмотр» | `public/app.js:1066` | rating only (`hasActualRating`); `watched` ignored | no rating ⇒ new (also `watched:true` with no rating) | unknown rating arrives as null ⇒ new; only guard: view not loaded |
| 2 | NEW badge | `public/app.js:1524-1529` | false if `watchedUnknown`/`ratingUnknown`/aggregate-unproved; else `watched!==true && actualRating==null` | NEW | the unknown flags exist only on the inert aggregate path, so unknown = missing = NEW in production |
| 3 | Finds client | `public/app.js:1850` | drop if started, on watchlist identity, or rating not null; `watched` not read | kept | view not loaded ⇒ kept |
| 4 | Similar films | `public/app.js:1924-1925` | rewatch = watched or rating | not rewatch | conflicted bridge ⇒ not consumed |
| 5 | Film page API (production) | `src/worker.js:541`, `:545`, `:566` | `actualRating = known number or null`; `watched = item?.watched===true` | **`watched:false`** emitted | refusal ⇒ 503 `{status:'unavailable',reason}`, never "unknown" |
| 6 | Film page API, aggregate path | `src/worker.js:736-739`, `src/catalog-film-aggregate.js:84-110` | watched only when `status==='present'` | key deleted + `watchedUnknown`/`ratingUnknown` | withheld with flags. Inert: `globalThis.catalogFilmAggregateConsumer` has no setter in `src` |
| 7 | `GET /api/enrichment/view` | `src/enrichment.js:4582-4592` | `actualRating: item.actualRating ?? null`; `watched: true\|false\|null` | null | unknown rating and known-unrated are both null |
| 8 | Finds server | `src/worker.js:353`, `:355`, `:484-530` | skip if consumed, or a watchlist fact (either value), or consumed TMDB, or watchlist TMDB | offered (by design, `docs/reference/api/catalog.md`) | ratings held ⇒ whole route 502 |
| 9 | Footer `newUnseen` | `src/enrichment.js:1955-2018` | counts verified catalog films not listed, watched or rated, with a fresh strong prediction | counted new | unreadable inputs ⇒ `{state:'unknown'}`, never 0 |
| 10 | Prediction queue rebuild | `src/enrichment.js:1654-1662` | **no personal predicate**; reads the whole view index for prediction fields | n/a | `ratings_domain_unavailable` above 20 000 rows or when held ⇒ the rebuild throws |
| 11 | Diagnostics freeze | `src/enrichment.js:775-781` | `actualAtFreeze ?? null`; non-null ⇒ excluded `rated_at_freeze` | unrated at freeze | unknown ⇒ unrated |
| 12 | `FilmAggregate` personal | `src/film-aggregate.js:366-405` | three-valued watched and rating; `conflict` wins over unknown; coverage not complete ⇒ `partial` | `unknown` | `unavailable` with `history_migration_pending` for Diary |
| 13 | Events / `presentRatingsEvents` | `src/worker.js:1199`, `:1013-1100` | removal rating = confirmed half star only | stays unrated; nothing inferred | title bridge capped at 50, not the canonical resolver |

Three different "consumed" definitions coexist in the client alone: rating-only (rows 1 and 3, 11), watched-or-rating (rows 2 and 4, server Finds and footer). No test pins `viewing` with `watched:true` and no rating, or a queue rebuild with ratings held. No taste-profile code reads ratings or watched; `prediction_film_diagnostics` reads aggregate coverage only. The `catalog` Finds entries carry no `watched` or `actualRating` field. `ratingKnown` exists only inside the aggregate and as the D1 column; no endpoint emits a plural `reasons`.

## 8. Offline feasibility: synthetic schema, scenarios and query plans

### 8.1 Method and limits

A single Node 22 script (`node:sqlite`, in-memory, no repository import, no network) builds a synthetic version of the ADR 0246 model, runs twenty-six scenarios and prints `EXPLAIN QUERY PLAN` for the read paths over 50 000 synthetic Films (100 000 fact rows, 50 000 floors, 50 000 viewings, 5 000 open source observations). The table names are illustrative and reserve nothing. The comparator (`compareObservations`, `diaryReadOrder`, `greater`, `applyObservation`) is a **port of `src/letterboxd-facts.js` semantics**, and the writer decides in JS against the effective state `greater(stored, floor)`, then commits **one batch** guarded by the row `rev`, the floor observation id, the stage marker generation, the sync epoch and the legacy generation. "Batch" is emulated with `BEGIN`/`COMMIT`/`ROLLBACK`: a statement that trips a `CHECK` guard rolls the whole batch back, the same pattern as `ratings_domain_cas`. **Limits:** SQLite is not D1 (no batch size, row, latency or billing limit is measured; the in-repo precedent for one batch is at most 950 statements in `src/owner-review-d1.js:230`); the data are synthetic; the plans prove index use, not a row bound or a latency; the comparator is a port, not the repository module, so parity with the real function is established by reading, not by an import; concurrency is emulated by a hook that commits another writer between a writer's read and its guarded batch on the same connection, not by separate connections; consumer behavior (outage isolation, UI predicates), the Diary same-day multi-row rules beyond key distinctness, the attempt budgets and any production cardinality are **not** exercised here and are listed as planned in ADR 0246. An earlier revision of this harness (13 scenarios) compared only against the stored row and had no floor; it is superseded by this one and its result is not used.

Command and result:

```bash
node --no-warnings personal-feasibility.mjs
```

### 8.2 Output (Node v22.23.5, run on 5 December 2026)

```text
=== scenarios ===
PASS S01 one Film, facts by film.id; legacy aliases are lineage only
PASS S02 coverage-aware three-valued read: complete empty read is a first-watch candidate, never watched=false; explicit none kept
PASS S03 explicit false with a rating keeps both facts (consumed by rating, watched stays false); false alone is not consumed
PASS S04 exact replay (same observation id) is a no-op: no history, rev unchanged
PASS S05 precedence at write: older loses; rank wins at equal time; a newer time beats rank
PASS S06 history carries previous value/observation and sourceRef; A->B->A appends a new changed entry; same-value newer reread appends none
PASS S07 diary order: later ingestedAt wins; one with ingestedAt beats one without; both missing fall to observation id; same observation id with a changed ingestedAt is a no-op
PASS S08 legacy floor-only evidence: before baseline the read would miss it (the invariant checker reports it); baseline publication materializes it through the one writer and the read is then known, none or watched-true, never a first-watch candidate for known evidence
PASS S09 after materialization an older archive observation loses, equal time resolves by rank, a newer observation replaces with the floor-origin observation as previous; a floor newer than the current fact replaces it with history
PASS S10 publication and carry decide against the stored fact only (the exact exception to the equal-id no-op): a floor already materialized carries as unchanged, absence from the next scan loses nothing, baseline parity holds
PASS S11 legacy rolled_back entries and repeated occurrences keep identity; re-import of the same history is idempotent
PASS S12 stale stage marker, stale sync epoch and stale legacy generation each refuse the whole batch (no fact, no history, no legacy bump)
PASS S13 concurrent writers: a writer that read before another commit is refused by the row guard and, on retry, decides on the new effective state
PASS S14 old writer exclusion after a flip: a legacy-store writer carries a slice fence shipped before the flip (passes while the slice is not open, refused after); the other slices stay writable
PASS S15 terminal disposition = candidate state + operation-history assertion (+ stage guards) in one batch; the rating fact is a separate preceding idempotent effect; a stale history refuses the disposition whole; replay after commit is refused
PASS S16 chunk settlement is assertion-based over idempotent per-film batches: facts precede the receipt; lost response and replay add nothing; a receipt that claims an unwritten item is refused whole
PASS S17 history content is immutable and its holder changes only through a ledger row (UPDATE of content, DELETE and an unledgered holder move all abort)
PASS S18 merge then immediate split restores every moved row exactly (facts, floors, history holders, viewings, lineage, source observations, displaced rows)
PASS S19 split after a post-merge write: a write of the surviving Film is kept, the other Film is restored; a write whose source identity belongs to the moved Film fails closed (needs_owner)
PASS S20 reconciliation classification: a Diary reread is a duplicate; a later-read correction on the same watched date is an ordered valid observation (fact and history follow the comparator, coverage stays complete); an actual contradictory duplicate of one source record is held as conflict with no guessed winner
PASS S21 coverage per Film: an open source observation for one of its external ids makes the read partial (not a first-watch candidate); a held stage is unavailable
PASS S22 incomplete or inconsistent baseline manifest fails closed; accounting identity input = attributed + duplicate + pending/conflict + excluded
PASS S23 a historical observation older than a nonzero retention watermark is stale in Film retention (nothing reset or faked) but is carried by listing evidence with the legacy fact's real observed time; the watermark is untouched
PASS S24 after the seal, with the retention writer closed: a listed id is witnessed in the publish batch, removed, snapshots pruned, and still excluded; the same ordered list writes nothing; a stale publisher is refused whole and writes no evidence; a lost response is read back, never re-executed; a later re-add keeps the first witness
PASS S25 seed completeness: a departed id known only to the pruned-away history and the admission ledger, an unresolved current member with no Film, an unknown timestamp and a superseded ledger entry are all witnessed; the naive two-set parity (legacy facts and current members joined through film_external_id) reports a false zero where the keyed parity reports the gap
PASS S26 activation and cutover: absent or unsealed capability is "unavailable", never an empty set; capture starts at the pinned version; an old-code publication in between lags captured_through so the seal is refused until the catch-up closes it; the seal also refuses a parity gap; after the seal a publication captures set-based
=== query plans (50k Films, 100k facts, 50k floors, 50k viewings, 5k open source observations, synthetic) ===
indexed   point read, both fact kinds, one Film
    SEARCH personal_fact USING PRIMARY KEY (film_id=?)
indexed   effective state: floor point read for the writer
    SEARCH personal_scan_floor USING PRIMARY KEY (film_id=? AND kind=?)
indexed   batch read, 50 Films
    SEARCH personal_fact USING PRIMARY KEY (film_id=?)
indexed   keyset page over facts
    SEARCH personal_fact USING PRIMARY KEY (film_id>?)
indexed   viewings of one Film, newest first
    SEARCH personal_viewing USING COVERING INDEX personal_viewing_by_date (film_id=?)
indexed   history of one Film
    SEARCH personal_fact_history USING INDEX personal_fact_history_film (film_id=?)
indexed   coverage: open source observations by the Film external ids
    SEARCH personal_source_observation USING INDEX personal_source_observation_open (ext_key=?)
    LIST SUBQUERY 1
    SEARCH film_external_id USING PRIMARY KEY (film_id=?)
    USE TEMP B-TREE FOR GROUP BY
indexed   ever-listed predicate for one Film (listing evidence by its external ids)
    SCAN CONSTANT ROW
    SCALAR SUBQUERY 1
    SEARCH x USING PRIMARY KEY (film_id=?)
    SEARCH e USING PRIMARY KEY (src_key=?)
indexed   consumed anti-join for a 200-Film candidate set (footer / Finds)
    CO-ROUTINE c
    SEARCH film USING PRIMARY KEY (id>?)
    SCAN c
    CORRELATED SCALAR SUBQUERY 2
    MULTI-INDEX OR
    INDEX 1
    SEARCH p USING PRIMARY KEY (film_id=? AND kind=?)
    INDEX 2
    SEARCH p USING PRIMARY KEY (film_id=? AND kind=?)
RESULT: all scenarios passed; no unbounded scan on per-Film reads
```

How to read it. S01 to S03 show the coverage-aware three-valued read: no row is `unknown`, an explicit NULL rating is `none`, an explicit `false` with a rating keeps both, a complete empty read is a first-watch candidate and never `watched=false`. S04 to S07 show the retained ordering (replay, rank and time, A→B→A with previous value and `sourceRef`, the diary `ingestedAt` rules including a missing value and an equal observation id with a later read). S08 to S10 are the floor cases and the materialization invariant: floor-only evidence is reported by the parity checker and materialized through the one writer (decided against the stored fact only), an older archive observation loses, equal-time rank, a newer floor replaces the fact with history, and the carry of an absent film's floor is `unchanged` with nothing lost. S11 shows legacy `rolled_back` entries and repeated occurrences with an idempotent re-import. S12 to S14 show the guards: stale marker, sync epoch and legacy generation each refuse the whole batch; a competing writer is refused by the row guard and its retry decides again; a legacy-store writer carrying a slice fence passes while the slice is not open and is refused after its flip, per slice. S15 and S16 show the two retained atomic units (candidate disposition with its operation-history assertion; chunk settlement assertion over idempotent per-film batches, with lost response and replay). S17 to S21 show immutable history with ledgered holder changes, a lossless merge and split, a split after a post-merge write (kept, restored, or `needs_owner`), a rule-based reconciliation classifier (a Diary reread is a duplicate, a later-read correction on the same date is an ordered valid observation, one immutable source record with two values is a held conflict), and per-Film coverage. S22 shows the accounting identity and the fail-closed manifest. S23 to S26 show the listing-evidence design for Finds on stand-in tables (not the production publisher): a historical observation older than a nonzero retention watermark is stale in retention but carried with its real time; a post-seal add, remove and prune with the retention writer closed stays excluded, a stale publisher is refused whole, a lost response is read back and a later re-add keeps the first witness; the seed covers a departed id known only to the admission ledger (honest unknown time), an unresolved current member with no Film and a superseded ledger entry, where a naive parity joined through `film_external_id` reports a false zero and the keyed parity does not; activation pins the pointer version, an old-code publication in between makes the seal refuse until the catch-up, an absent, unsealed or lagging capability is `unavailable` and never an empty set (bounded marker and pointer check), a new publisher does not advance the contiguous prefix past a missed predecessor, and an old-code publisher that restarts and reads fresh state after the seal is aborted by a database trigger on the snapshot insert (a stand-in for the migration-owned trigger of ADR 0246 decision 7.1; a generation bump alone would not stop it). S20 also fixes the reconciliation classifier for one Diary observation with a read time and one without (both arrival orders). The `SCAN c` in the last plan is the 200-row candidate sub-select, each candidate is a primary-key search; it is bounded by the candidate set, not by the table.

Not demonstrated: the source-specific proof rules (they stay in the producers), conflict rows for equal-order different values beyond the classifier cases of S20, the scan-replacement writer itself (S10 models its carry step), real D1 limits, concurrent writers on separate connections, and every consumer-side behavior.

<details>
<summary>The harness (copy to a file and run with Node 22)</summary>

```js
// AIR-829 offline feasibility harness, revision 2 (synthetic data, in-memory SQLite). Not a migration, not production code.
// The comparator below is a verbatim port of compareObservations / diaryReadOrder / greater / applyObservation (src/letterboxd-facts.js);
// the writer decides in JS against the EFFECTIVE state (greater of the stored fact and the scan floor) and commits one guarded batch.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const db = new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE film(id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE film_external_id(film_id TEXT NOT NULL, ext_key TEXT NOT NULL, PRIMARY KEY(film_id, ext_key)) WITHOUT ROWID; -- Film domain (ADR 0241), consumed
CREATE INDEX film_external_id_by_key ON film_external_id(ext_key);
CREATE TABLE personal_authority(slice TEXT PRIMARY KEY, mode TEXT NOT NULL, generation INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE legacy_authority(id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, generation INTEGER NOT NULL);   -- ratings_domain_authority stand-in
CREATE TABLE sync_epoch(id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL);                                 -- letterboxd_sync_mode stand-in
CREATE TABLE personal_guard(id INTEGER PRIMARY KEY CHECK(id=1), ok INTEGER NOT NULL CHECK(ok>=1));
INSERT INTO personal_guard VALUES(1,1);
INSERT INTO personal_authority VALUES('facts','open',7);
INSERT INTO legacy_authority VALUES(1,'facts_in_docs',4000);
INSERT INTO sync_epoch VALUES(1,3);

-- Current fact: one row per (film, kind). No row = unknown. rating value NULL = explicit "no rating". ingested_at NULL = missing.
CREATE TABLE personal_fact(
  film_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('rating','watched')), value INTEGER,
  observed_at INTEGER NOT NULL, source TEXT NOT NULL, source_ref TEXT, source_key TEXT, ingested_at INTEGER, observation_id TEXT NOT NULL,
  effective_on TEXT, rev INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(film_id, kind),
  CHECK(kind<>'watched' OR value IN (0,1)), CHECK(kind<>'rating' OR value IS NULL OR value BETWEEN 1 AND 10)) WITHOUT ROWID;

-- Scan floor: the full observation a complete films-list scan makes of one film and fact (ADR 0024 decisions 2 to 4).
CREATE TABLE personal_scan_floor(
  film_id TEXT NOT NULL, kind TEXT NOT NULL, value INTEGER, observed_at INTEGER NOT NULL, source TEXT NOT NULL, source_ref TEXT,
  observation_id TEXT NOT NULL, scan_id TEXT NOT NULL, PRIMARY KEY(film_id, kind)) WITHOUT ROWID;

-- Rating history (the only history the current store keeps). Content is immutable; film_id is the current holder and changes only
-- through a reassignment ledger row; origin_film_id and event_id are stable. occurrence distinguishes repeated entries of one observation.
CREATE TABLE personal_fact_history(
  event_id INTEGER PRIMARY KEY AUTOINCREMENT, origin_film_id TEXT NOT NULL, film_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL CHECK(entry_kind IN ('first_observed','changed','rolled_back')), occurrence INTEGER NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL, value INTEGER, observed_at INTEGER NOT NULL, source TEXT NOT NULL, source_ref TEXT, observation_id TEXT NOT NULL,
  previous_value INTEGER, previous_observed_at INTEGER, previous_source TEXT, previous_observation_id TEXT,
  UNIQUE(origin_film_id, entry_kind, observation_id, occurrence));
CREATE INDEX personal_fact_history_film ON personal_fact_history(film_id, event_id);

CREATE TABLE personal_viewing(film_id TEXT NOT NULL, viewing_key TEXT NOT NULL, watched_date TEXT NOT NULL, rating_at_entry INTEGER,
  rewatch INTEGER CHECK(rewatch IS NULL OR rewatch IN (0,1)), viewings_certain INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(film_id, viewing_key)) WITHOUT ROWID;
CREATE INDEX personal_viewing_by_date ON personal_viewing(film_id, watched_date DESC);

-- Source observations not (yet) attributed to a verified Film. ext_key is the external id they claim (indexed). Never read by film.id readers.
CREATE TABLE personal_source_observation(
  source_key TEXT NOT NULL, ext_key TEXT NOT NULL, kind TEXT NOT NULL, observation_id TEXT NOT NULL, value INTEGER, observed_at INTEGER NOT NULL,
  source TEXT NOT NULL, source_ref TEXT, ingested_at INTEGER, status TEXT NOT NULL CHECK(status IN ('pending','conflict','attributed','duplicate','excluded')), film_id TEXT,
  PRIMARY KEY(source_key, kind, observation_id)) WITHOUT ROWID;
CREATE INDEX personal_source_observation_open ON personal_source_observation(ext_key) WHERE status IN ('pending','conflict');

-- Stand-ins for tables owned by OTHER domains (consumed, never written by Personal): Film retention (ADR 0086/0173) and the Watchlist journal (ADR 0186).
CREATE TABLE film_retention(film_id TEXT PRIMARY KEY, watchlist INTEGER NOT NULL CHECK(watchlist IN (0,1)), observed_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE film_retention_scan(id INTEGER PRIMARY KEY CHECK(id=1), observed_at INTEGER NOT NULL);
INSERT INTO film_retention_scan VALUES(1,0);
CREATE TABLE watchlist_pointer(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, snapshot_id TEXT); INSERT INTO watchlist_pointer VALUES(1,0,NULL);
CREATE TABLE watchlist_snap(snapshot_id TEXT PRIMARY KEY, version INTEGER NOT NULL UNIQUE, observed_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE watchlist_snap_member(snapshot_id TEXT NOT NULL, lid TEXT NOT NULL, PRIMARY KEY(snapshot_id, lid)) WITHOUT ROWID;   -- LID-keyed, as the real watchlist_member
CREATE TABLE watchlist_ledger(lid TEXT PRIMARY KEY, state TEXT NOT NULL, first_seen_snapshot_id TEXT NOT NULL) WITHOUT ROWID;     -- the admission ledger: never deleted (source work state, read only by the seed)
-- Watchlist-domain listing evidence (ADR 0186 amendment): one row per raw source key, first RECORDED witness (not a chronological minimum), witnessed_at may be unknown (NULL), never pruned, not a state.
CREATE TABLE watchlist_listing_evidence(src_key TEXT PRIMARY KEY, witness TEXT NOT NULL, witnessed_at INTEGER, source_ref TEXT) WITHOUT ROWID;
CREATE TABLE listing_evidence_marker(id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL CHECK(mode IN ('capture','sealed')), generation INTEGER NOT NULL, captured_through INTEGER NOT NULL); -- absent row = capability absent
-- The irreversible writer exclusion (modeled on the migration-owned triggers watchlist_cas_required and watchlist_discovery_wake_*): once sealed, no snapshot may be inserted unless the SAME batch already advanced captured_through to its version.
-- An old-code publisher that restarts, reads the current authority generation fresh and runs its unchanged batch is aborted by the database itself; a code rollback cannot remove a trigger.
CREATE TRIGGER listing_evidence_capture_required BEFORE INSERT ON watchlist_snap
WHEN (SELECT mode FROM listing_evidence_marker WHERE id=1)='sealed' AND (SELECT captured_through FROM listing_evidence_marker WHERE id=1)<>NEW.version
BEGIN SELECT RAISE(ABORT, 'listing_evidence_capture_required'); END;
CREATE TABLE legacy_watchlist_fact(src_key TEXT PRIMARY KEY, value INTEGER NOT NULL, observed_at INTEGER NOT NULL) WITHOUT ROWID; -- the legacy watchlist fact keyed by its raw source key (input of the dry run only)

CREATE TABLE personal_lineage(legacy_key TEXT PRIMARY KEY, film_id TEXT NOT NULL, manifest_id TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE personal_reassignment(id INTEGER PRIMARY KEY AUTOINCREMENT, from_film TEXT NOT NULL, to_film TEXT NOT NULL, reverses_id INTEGER);
CREATE TABLE personal_reassignment_item(reassignment_id INTEGER NOT NULL, tbl TEXT NOT NULL, k1 TEXT NOT NULL, k2 TEXT NOT NULL DEFAULT '',
  from_film TEXT NOT NULL, to_film TEXT NOT NULL, rev_at_move INTEGER, PRIMARY KEY(reassignment_id, tbl, k1, k2)) WITHOUT ROWID;
CREATE TABLE personal_displaced(reassignment_id INTEGER NOT NULL, tbl TEXT NOT NULL, film_id TEXT NOT NULL, k TEXT NOT NULL, row_json TEXT NOT NULL,
  PRIMARY KEY(reassignment_id, tbl, film_id, k)) WITHOUT ROWID;

CREATE TRIGGER personal_fact_history_no_delete BEFORE DELETE ON personal_fact_history BEGIN SELECT RAISE(ABORT,'history_immutable'); END;
CREATE TRIGGER personal_fact_history_immutable BEFORE UPDATE ON personal_fact_history
 WHEN NEW.event_id IS NOT OLD.event_id OR NEW.origin_film_id IS NOT OLD.origin_film_id OR NEW.entry_kind IS NOT OLD.entry_kind OR NEW.occurrence IS NOT OLD.occurrence
   OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.value IS NOT OLD.value OR NEW.observed_at IS NOT OLD.observed_at OR NEW.source IS NOT OLD.source
   OR NEW.source_ref IS NOT OLD.source_ref OR NEW.observation_id IS NOT OLD.observation_id OR NEW.previous_value IS NOT OLD.previous_value
   OR NEW.previous_observed_at IS NOT OLD.previous_observed_at OR NEW.previous_source IS NOT OLD.previous_source
   OR NEW.previous_observation_id IS NOT OLD.previous_observation_id
   OR NEW.film_id IS OLD.film_id
   OR NOT EXISTS (SELECT 1 FROM personal_reassignment_item WHERE tbl='history' AND k1=CAST(OLD.event_id AS TEXT) AND from_film=OLD.film_id AND to_film=NEW.film_id)
 BEGIN SELECT RAISE(ABORT,'history_immutable'); END;

CREATE TABLE personal_rated_candidate(archive_sha TEXT NOT NULL, lid TEXT NOT NULL, state TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(archive_sha,lid)) WITHOUT ROWID;
CREATE TABLE personal_operation_history(op_key TEXT PRIMARY KEY, applied INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE personal_receipt(op_key TEXT PRIMARY KEY, write_attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL) WITHOUT ROWID;
`);

// ---- comparator: verbatim semantics of src/letterboxd-facts.js
const RANK = { owner: 4, films_list: 3, film_page: 2, watchlist: 2, export: 1, diary: 1 };
const rank = (s) => RANK[s];
function diaryReadOrder(a, b) {
  if (a.source !== 'diary' || b.source !== 'diary') return 0;
  const aOk = a.ingestedAt != null, bOk = b.ingestedAt != null;
  if (aOk && bOk && a.ingestedAt !== b.ingestedAt) return a.ingestedAt - b.ingestedAt;
  if (aOk !== bOk) return aOk ? 1 : -1;
  return 0;
}
function compare(a, b) {
  const t = a.observedAt - b.observedAt; if (t) return t;
  const r = rank(a.source) - rank(b.source); if (r) return r;
  const d = diaryReadOrder(a, b); if (d) return d;
  return a.observationId < b.observationId ? -1 : a.observationId > b.observationId ? 1 : 0;
}
const greater = (a, b) => (!a ? b : !b ? a : compare(a, b) >= 0 ? a : b);
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
function decide(stored, floor, inc, kind) { // = applyObservation, returning what to write instead of mutating
  const eff = greater(stored, floor);
  if (eff && eff.observationId === inc.observationId) return { outcome: 'unchanged', tie: false };
  const tie = !!eff && eff.observedAt === inc.observedAt && !same(eff.value, inc.value);
  if (eff && compare(inc, eff) < 0) return { outcome: 'older', tie };
  if (stored && same(stored.value, inc.value) && compare(inc, stored) <= 0) return { outcome: 'unchanged', tie };
  const history = kind === 'rating' && !(eff && same(eff.value, inc.value)) ? { entryKind: eff ? 'changed' : 'first_observed', previous: eff || null } : null;
  return { outcome: stored ? 'replaces' : 'new', tie, write: true, history };
}

const rowObs = (r) => (r ? { value: r.value, observedAt: r.observed_at, source: r.source, ingestedAt: r.ingested_at, observationId: r.observation_id } : null);
const readState = (film, kind) => {
  const f = db.prepare('SELECT * FROM personal_fact WHERE film_id=? AND kind=?').get(film, kind);
  const fl = db.prepare('SELECT * FROM personal_scan_floor WHERE film_id=? AND kind=?').get(film, kind);
  return { stored: rowObs(f), rev: f ? f.rev : 0, floor: rowObs(fl), floorId: fl ? fl.observation_id : '' };
};

function batch(fn) { db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); return 'committed'; } catch (e) { db.exec('ROLLBACK'); return 'refused:' + String(e.message).split(':')[0]; } }
const guard = (sql, params) => db.prepare(`UPDATE personal_guard SET ok = CASE WHEN ${sql} THEN 1 ELSE 0 END WHERE id=1`).run(params);
// Guards every fact batch carries: the stage marker generation, the Letterboxd sync epoch, and the legacy marker generation (compat bump).
function stageGuards({ gen = 7, epoch = 3, legacyGen = 4000 } = {}) {
  guard(`EXISTS(SELECT 1 FROM personal_authority WHERE slice='facts' AND mode='open' AND generation=:gen)`, { gen });
  guard(`(SELECT epoch FROM sync_epoch WHERE id=1)=:epoch`, { epoch });
  guard(`EXISTS(SELECT 1 FROM legacy_authority WHERE id=1 AND generation=:legacyGen)`, { legacyGen });
  db.prepare(`UPDATE legacy_authority SET generation=generation+1 WHERE id=1`).run(); // compat bump while a consumer pins the legacy generation
}
function writeStatements(o, d, st) {
  if (d.history) {
    const n = db.prepare(`SELECT count(*) c FROM personal_fact_history WHERE origin_film_id=? AND entry_kind=? AND observation_id=?`).get(o.film, d.history.entryKind, o.observationId).c;
    const p = d.history.previous;
    db.prepare(`INSERT INTO personal_fact_history(origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,source_ref,observation_id,previous_value,previous_observed_at,previous_source,previous_observation_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(o.film, o.film, d.history.entryKind, n, o.recordedAt ?? 0, o.value ?? null, o.observedAt, o.source, o.sourceRef ?? null, o.observationId,
      p ? p.value : null, p ? p.observedAt : null, p ? p.source : null, p ? p.observationId : null);
  }
  db.prepare(`INSERT INTO personal_fact(film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,kind) DO UPDATE SET value=excluded.value, observed_at=excluded.observed_at, source=excluded.source,
    source_ref=excluded.source_ref, source_key=excluded.source_key, ingested_at=excluded.ingested_at, observation_id=excluded.observation_id,
    effective_on=excluded.effective_on, rev=personal_fact.rev+1`).run(o.film, o.kind, o.value ?? null, o.observedAt, o.source, o.sourceRef ?? null, o.sourceKey ?? null, o.ingestedAt ?? null, o.observationId, o.effectiveOn ?? null);
}
// One writer attempt: read the effective state, decide with the retained comparator, commit ONE batch guarded by rev, floor observation and the stage guards.
function attempt(o, opts = {}, hook = null) {
  const st = readState(o.film, o.kind);
  const snap = { gen: db.prepare("SELECT generation g FROM personal_authority WHERE slice='facts'").get().g, epoch: db.prepare('SELECT epoch e FROM sync_epoch').get().e, legacyGen: db.prepare('SELECT generation g FROM legacy_authority').get().g };
  const inc = { value: o.value ?? null, observedAt: o.observedAt, source: o.source, ingestedAt: o.ingestedAt ?? null, observationId: o.observationId };
  const d = decide(st.stored, st.floor, inc, o.kind);
  if (hook) hook();
  if (!d.write) return { outcome: d.outcome, tie: d.tie };
  const r = batch(() => {
    stageGuards({ ...snap, ...opts });
    guard(`COALESCE((SELECT rev FROM personal_fact WHERE film_id=:f AND kind=:k),0)=:rev`, { f: o.film, k: o.kind, rev: st.rev });
    guard(`COALESCE((SELECT observation_id FROM personal_scan_floor WHERE film_id=:f AND kind=:k),'')=:fl`, { f: o.film, k: o.kind, fl: st.floorId });
    writeStatements(o, d, st);
  });
  return { outcome: d.outcome, tie: d.tie, batch: r, retry: r === 'refused:CHECK constraint failed' };
}
function write(o, opts = {}, hook = null) {
  let r;
  for (let i = 0; i < 5; i++) { r = attempt(o, opts, i === 0 ? hook : null); if (!r.retry) return r; }
  return r;
}
const fact = (film, kind) => db.prepare('SELECT value,source,observation_id,rev FROM personal_fact WHERE film_id=? AND kind=?').get(film, kind);
const hist = (film) => db.prepare('SELECT entry_kind,value,previous_value,previous_observation_id,source_ref,observation_id,occurrence FROM personal_fact_history WHERE origin_film_id=? ORDER BY event_id').all(film);
const addFilm = (id, ...ext) => { db.prepare('INSERT OR IGNORE INTO film VALUES(?)').run(id); for (const e of ext) db.prepare('INSERT OR IGNORE INTO film_external_id VALUES(?,?)').run(id, e); };
const floor = (film, kind, value, observedAt, observationId, scan = 'scan1') =>
  db.prepare('INSERT OR REPLACE INTO personal_scan_floor VALUES(?,?,?,?,?,?,?,?)').run(film, kind, value, observedAt, 'films_list', scan, observationId, scan);

// ---- reader with coverage. coverage is complete only when the stage is open and no open source observation names one of the Film's external ids.
function readPersonal(film) {
  const marker = db.prepare("SELECT mode FROM personal_authority WHERE slice='facts'").get();
  if (!marker || marker.mode !== 'open') return { coverage: { state: 'unavailable', reason: 'stage_not_open' } };
  const open = db.prepare(`SELECT status, count(*) c FROM personal_source_observation WHERE status IN ('pending','conflict')
    AND ext_key IN (SELECT ext_key FROM film_external_id WHERE film_id=?) GROUP BY status`).all(film);
  const w = fact(film, 'watched'), r = fact(film, 'rating');
  const coverage = open.length ? { state: open.some((x) => x.status === 'conflict') ? 'conflict' : 'partial', reason: 'open_source_observation' } : { state: 'complete' };
  const out = {
    watched: w ? w.value === 1 : 'unknown',
    rating: r ? (r.value === null ? { state: 'none' } : { state: 'known', halfStars: r.value }) : { state: 'unknown' },
    coverage,
  };
  out.consumed = (w && w.value === 1) || (r && r.value !== null) ? true : false;
  out.firstWatchCandidate = coverage.state === 'complete' && !out.consumed; // a complete read with no consuming fact; never "watched=false"
  return out;
}

const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ' :: ' + e.message]); } };
const T = 1_700_000_000_000;

check('S01 one Film, facts by film.id; legacy aliases are lineage only', () => {
  addFilm('film:1', 'letterboxd:aaa', 'tmdb:603');
  db.prepare("INSERT INTO personal_lineage VALUES('lb-aaa','film:1','m1'),('tmdb-603','film:1','m1')").run();
  assert.equal(write({ film: 'film:1', kind: 'rating', value: 8, observedAt: T, source: 'film_page', observationId: 'o1' }).batch, 'committed');
  assert.deepEqual(readPersonal('film:1').rating, { state: 'known', halfStars: 8 });
});
check('S02 coverage-aware three-valued read: complete empty read is a first-watch candidate, never watched=false; explicit none kept', () => {
  addFilm('film:2');
  assert.deepEqual(readPersonal('film:2'), { watched: 'unknown', rating: { state: 'unknown' }, coverage: { state: 'complete' }, consumed: false, firstWatchCandidate: true });
  write({ film: 'film:2', kind: 'rating', value: null, observedAt: T, source: 'films_list', observationId: 'o2' });
  const r = readPersonal('film:2'); assert.deepEqual(r.rating, { state: 'none' }); assert.equal(r.watched, 'unknown'); assert.equal(r.firstWatchCandidate, true);
});
check('S03 explicit false with a rating keeps both facts (consumed by rating, watched stays false); false alone is not consumed', () => {
  addFilm('film:3'); write({ film: 'film:3', kind: 'watched', value: 0, observedAt: T, source: 'owner', observationId: 'o3a' });
  let r = readPersonal('film:3'); assert.equal(r.watched, false); assert.equal(r.consumed, false); assert.equal(r.firstWatchCandidate, true);
  write({ film: 'film:3', kind: 'rating', value: 6, observedAt: T + 1, source: 'film_page', observationId: 'o3b' });
  r = readPersonal('film:3'); assert.equal(r.watched, false); assert.deepEqual(r.rating, { state: 'known', halfStars: 6 }); assert.equal(r.consumed, true); assert.equal(r.firstWatchCandidate, false);
});
check('S04 exact replay (same observation id) is a no-op: no history, rev unchanged', () => {
  const before = fact('film:1', 'rating'), n = hist('film:1').length;
  const r = write({ film: 'film:1', kind: 'rating', value: 8, observedAt: T, source: 'film_page', observationId: 'o1' });
  assert.equal(r.outcome, 'unchanged'); assert.deepEqual(fact('film:1', 'rating'), before); assert.equal(hist('film:1').length, n);
});
check('S05 precedence at write: older loses; rank wins at equal time; a newer time beats rank', () => {
  assert.equal(write({ film: 'film:1', kind: 'rating', value: 2, observedAt: T - 1000, source: 'owner', observationId: 'old-owner' }).outcome, 'older');
  assert.equal(fact('film:1', 'rating').value, 8);
  write({ film: 'film:1', kind: 'rating', value: 10, observedAt: T, source: 'owner', observationId: 'own-eq' }); assert.equal(fact('film:1', 'rating').value, 10);
  write({ film: 'film:1', kind: 'rating', value: 4, observedAt: T + 5, source: 'export', observationId: 'newer-export' }); assert.equal(fact('film:1', 'rating').value, 4);
});
check('S06 history carries previous value/observation and sourceRef; A->B->A appends a new changed entry; same-value newer reread appends none', () => {
  addFilm('film:5');
  for (const [i, v] of [[1, 6], [2, 8], [3, 6]]) write({ film: 'film:5', kind: 'rating', value: v, observedAt: T + i, source: 'film_page', sourceRef: 'ref' + i, observationId: 'a' + i, recordedAt: 100 + i });
  const h = hist('film:5'); assert.deepEqual(h.map((x) => [x.entry_kind, x.value, x.previous_value]), [['first_observed', 6, null], ['changed', 8, 6], ['changed', 6, 8]]);
  assert.equal(h[1].previous_observation_id, 'a1'); assert.equal(h[2].source_ref, 'ref3');
  write({ film: 'film:5', kind: 'rating', value: 6, observedAt: T + 9, source: 'film_page', observationId: 'a9' });
  assert.equal(hist('film:5').length, 3); assert.equal(fact('film:5', 'rating').observation_id, 'a9');
});
check('S07 diary order: later ingestedAt wins; one with ingestedAt beats one without; both missing fall to observation id; same observation id with a changed ingestedAt is a no-op', () => {
  addFilm('film:6');
  write({ film: 'film:6', kind: 'rating', value: 6, observedAt: T, source: 'diary', ingestedAt: 100, observationId: 'd1' });
  write({ film: 'film:6', kind: 'rating', value: 8, observedAt: T, source: 'diary', ingestedAt: 200, observationId: 'd0' }); assert.equal(fact('film:6', 'rating').value, 8);
  assert.equal(write({ film: 'film:6', kind: 'rating', value: 2, observedAt: T, source: 'diary', ingestedAt: 150, observationId: 'd9' }).outcome, 'older');
  assert.equal(write({ film: 'film:6', kind: 'rating', value: 8, observedAt: T, source: 'diary', ingestedAt: 999, observationId: 'd0' }).outcome, 'unchanged'); // same id, later read: no-op before the tie-break
  assert.equal(fact('film:6', 'rating').observation_id, 'd0');
  addFilm('film:6b');
  write({ film: 'film:6b', kind: 'rating', value: 4, observedAt: T, source: 'diary', observationId: 'm-a' });                      // stored without ingestedAt
  write({ film: 'film:6b', kind: 'rating', value: 6, observedAt: T, source: 'diary', ingestedAt: 1, observationId: 'm-0' });       // with ingestedAt: wins
  assert.equal(fact('film:6b', 'rating').value, 6);
  write({ film: 'film:6b', kind: 'rating', value: 2, observedAt: T, source: 'diary', observationId: 'm-z' });                      // without: loses to the one that has it
  assert.equal(fact('film:6b', 'rating').value, 6);
  addFilm('film:6c');
  write({ film: 'film:6c', kind: 'rating', value: 4, observedAt: T, source: 'diary', observationId: 'm-a' });
  write({ film: 'film:6c', kind: 'rating', value: 2, observedAt: T, source: 'diary', observationId: 'm-b' });                       // both without: observation id decides
  assert.equal(fact('film:6c', 'rating').value, 2);
});
// Floor publication (baseline, and the contract of any scan writer): the floor observation is applied through the one writer against the STORED fact only
// (the floor being published is the incoming observation; compared with an effective state that already contains it, the retained equal-id rule would make it a no-op),
// and the floor row is upserted in the same guarded batch. Invariant afterwards: every floor row has a fact row that is not older than it.
function publishFloor(film, kind, f) {
  const st = readState(film, kind);
  const inc = { value: f.value, observedAt: f.observedAt, source: 'films_list', ingestedAt: null, observationId: f.observationId };
  const d = decide(st.stored, null, inc, kind);
  const o = { film, kind, value: f.value, observedAt: f.observedAt, source: 'films_list', sourceRef: f.scanId, observationId: f.observationId };
  const batchResult = batch(() => {
    stageGuards({ legacyGen: db.prepare('SELECT generation g FROM legacy_authority').get().g });
    guard(`COALESCE((SELECT rev FROM personal_fact WHERE film_id=:f AND kind=:k),0)=:rev`, { f: film, k: kind, rev: st.rev });
    guard(`COALESCE((SELECT observation_id FROM personal_scan_floor WHERE film_id=:f AND kind=:k),'')=:fl`, { f: film, k: kind, fl: st.floorId });
    if (d.write) writeStatements(o, d, st);
    if (!st.floor || compare(inc, st.floor) >= 0) floor(film, kind, f.value, f.observedAt, f.observationId, f.scanId);
  });
  return { outcome: d.outcome, batch: batchResult };
}
const floorViolations = () => db.prepare('SELECT * FROM personal_scan_floor').all().filter((fl) => {
  const f = db.prepare('SELECT * FROM personal_fact WHERE film_id=? AND kind=?').get(fl.film_id, fl.kind);
  return !f || compare(rowObs(f), { value: fl.value, observedAt: fl.observed_at, source: fl.source, ingestedAt: null, observationId: fl.observation_id }) < 0;
}).length;
const materializeFloors = () => { for (const fl of db.prepare('SELECT * FROM personal_scan_floor').all()) publishFloor(fl.film_id, fl.kind, { value: fl.value, observedAt: fl.observed_at, observationId: fl.observation_id, scanId: fl.scan_id }); };
check('S08 legacy floor-only evidence: before baseline the read would miss it (the invariant checker reports it); baseline publication materializes it through the one writer and the read is then known, none or watched-true, never a first-watch candidate for known evidence', () => {
  for (const f of ['film:f1', 'film:f1b', 'film:f1c']) addFilm(f);
  floor('film:f1', 'rating', 8, T + 100, 'floor-f1'); floor('film:f1b', 'rating', null, T + 100, 'floor-f1b'); floor('film:f1c', 'watched', 1, T + 100, 'floor-f1c');
  assert.equal(floorViolations(), 3); assert.equal(readPersonal('film:f1').firstWatchCandidate, true); // the legacy record-only read: this is the gap the invariant closes
  materializeFloors(); assert.equal(floorViolations(), 0);
  assert.deepEqual(readPersonal('film:f1').rating, { state: 'known', halfStars: 8 }); assert.equal(readPersonal('film:f1').firstWatchCandidate, false);
  assert.deepEqual(readPersonal('film:f1b').rating, { state: 'none' }); assert.equal(readPersonal('film:f1b').consumed, false);
  assert.equal(readPersonal('film:f1c').watched, true); assert.equal(readPersonal('film:f1c').consumed, true);
  assert.deepEqual(hist('film:f1').map((x) => [x.entry_kind, x.value, x.source_ref]), [['first_observed', 8, 'scan1']]); // provenance of the scan is kept
});
check('S09 after materialization an older archive observation loses, equal time resolves by rank, a newer observation replaces with the floor-origin observation as previous; a floor newer than the current fact replaces it with history', () => {
  assert.equal(write({ film: 'film:f1', kind: 'rating', value: 4, observedAt: T + 50, source: 'export', observationId: 'arch-old' }).outcome, 'older');
  assert.equal(write({ film: 'film:f1', kind: 'rating', value: 8, observedAt: T + 60, source: 'owner', observationId: 'own-same-older' }).outcome, 'older');
  assert.equal(write({ film: 'film:f1', kind: 'rating', value: 6, observedAt: T + 200, source: 'export', observationId: 'arch-new' }).outcome, 'replaces');
  assert.deepEqual({ ...hist('film:f1').at(-1) }, { entry_kind: 'changed', value: 6, previous_value: 8, previous_observation_id: 'floor-f1', source_ref: null, observation_id: 'arch-new', occurrence: 0 });
  addFilm('film:f2'); write({ film: 'film:f2', kind: 'rating', value: 4, observedAt: T + 10, source: 'export', observationId: 'x1' });
  floor('film:f2', 'rating', 9, T + 500, 'floor-f2'); assert.equal(floorViolations() >= 1, true); materializeFloors(); assert.equal(floorViolations(), 0);
  assert.equal(fact('film:f2', 'rating').value, 9); assert.deepEqual(hist('film:f2').map((x) => [x.entry_kind, x.value, x.previous_value]), [['first_observed', 4, null], ['changed', 9, 4]]);
  assert.equal(write({ film: 'film:f2', kind: 'rating', value: 2, observedAt: T + 400, source: 'export', observationId: 'x2' }).outcome, 'older');
  assert.equal(write({ film: 'film:f2', kind: 'rating', value: 3, observedAt: T + 500, source: 'export', observationId: 'x3' }).outcome, 'older'); // rank export 1 < films_list 3
  assert.equal(write({ film: 'film:f2', kind: 'rating', value: 7, observedAt: T + 500, source: 'owner', observationId: 'x4' }).outcome, 'replaces');
});
check('S10 publication and carry decide against the stored fact only (the exact exception to the equal-id no-op): a floor already materialized carries as unchanged, absence from the next scan loses nothing, baseline parity holds', () => {
  addFilm('film:f3'); floor('film:f3', 'rating', 7, T + 10, 'oldscan-f3', 'scan1'); materializeFloors();
  const n = hist('film:f3').length, rev = fact('film:f3', 'rating').rev;
  const again = publishFloor('film:f3', 'rating', { value: 7, observedAt: T + 10, observationId: 'oldscan-f3', scanId: 'scan1' }); // the carry step on a later scan that lacks the film
  assert.equal(again.outcome, 'unchanged'); assert.equal(hist('film:f3').length, n); assert.equal(fact('film:f3', 'rating').rev, rev);
  // decided against the effective state instead, the carry of a NOT yet materialized floor would be a silent no-op: this is why publication excludes the floor being published
  const st = readState('film:f3', 'rating'); assert.equal(decide(st.stored, st.floor, { value: 7, observedAt: T + 10, source: 'films_list', ingestedAt: null, observationId: 'oldscan-f3' }, 'rating').outcome, 'unchanged');
  db.prepare("DELETE FROM personal_scan_floor WHERE film_id='film:f3'").run(); assert.equal(fact('film:f3', 'rating').value, 7);
});
check('S11 legacy rolled_back entries and repeated occurrences keep identity; re-import of the same history is idempotent', () => {
  addFilm('film:h1');
  const imp = db.prepare(`INSERT OR IGNORE INTO personal_fact_history(origin_film_id,film_id,entry_kind,occurrence,recorded_at,value,observed_at,source,observation_id)
    VALUES('film:h1','film:h1',?,?,?,?,?,'export',?)`);
  for (let pass = 0; pass < 2; pass++) { imp.run('changed', 0, 1, 6, T, 'obs-A'); imp.run('rolled_back', 0, 2, 6, T, 'obs-A'); imp.run('changed', 1, 3, 6, T, 'obs-A'); }
  assert.equal(db.prepare("SELECT count(*) c FROM personal_fact_history WHERE origin_film_id='film:h1'").get().c, 3);
});
check('S12 stale stage marker, stale sync epoch and stale legacy generation each refuse the whole batch (no fact, no history, no legacy bump)', () => {
  addFilm('film:7'); const legacy0 = db.prepare('SELECT generation g FROM legacy_authority').get().g;
  for (const opts of [{ gen: 6 }, { epoch: 2 }, { legacyGen: legacy0 - 1 }]) {
    const r = write({ film: 'film:7', kind: 'rating', value: 8, observedAt: T, source: 'owner', observationId: 'x' }, opts);
    assert.equal(r.batch.startsWith('refused'), true);
  }
  assert.equal(fact('film:7', 'rating'), undefined); assert.equal(hist('film:7').length, 0); assert.equal(db.prepare('SELECT generation g FROM legacy_authority').get().g, legacy0);
  assert.equal(write({ film: 'film:7', kind: 'rating', value: 8, observedAt: T, source: 'owner', observationId: 'x' }, { legacyGen: legacy0 }).batch, 'committed');
  assert.equal(db.prepare('SELECT generation g FROM legacy_authority').get().g, legacy0 + 1); // compat bump kept while a consumer pins it
});
check('S13 concurrent writers: a writer that read before another commit is refused by the row guard and, on retry, decides on the new effective state', () => {
  addFilm('film:c1');
  const r = write({ film: 'film:c1', kind: 'rating', value: 4, observedAt: T + 5, source: 'export', observationId: 'slow' }, {},
    () => write({ film: 'film:c1', kind: 'rating', value: 9, observedAt: T + 50, source: 'owner', observationId: 'fast' }));
  assert.equal(fact('film:c1', 'rating').value, 9); assert.equal(r.outcome, 'older'); // the retried slow writer found the newer observation
  assert.deepEqual(hist('film:c1').map((x) => x.value), [9]);
  addFilm('film:c2'); floor('film:c2', 'rating', 5, T + 10, 'fl-c2');
  write({ film: 'film:c2', kind: 'rating', value: 3, observedAt: T + 20, source: 'export', observationId: 'slow2' }, {}, () => floor('film:c2', 'rating', 7, T + 99, 'fl-c2b'));
  assert.equal(fact('film:c2', 'rating'), undefined); // the floor moved between read and commit: the guard refused, the retry saw a newer floor and the write was older
});
check('S14 old writer exclusion after a flip: a legacy-store writer carries a slice fence shipped before the flip (passes while the slice is not open, refused after); the other slices stay writable', () => {
  const legacyWrite = (slice) => batch(() => guard(`NOT EXISTS (SELECT 1 FROM personal_authority WHERE slice=:s AND mode='open')`, { s: slice }));
  db.prepare("INSERT OR REPLACE INTO personal_authority VALUES('history','legacy',1)").run();
  assert.equal(legacyWrite('facts').startsWith('refused'), true);   // facts slice is open (flipped): the legacy fact-document writer is excluded
  assert.equal(legacyWrite('history'), 'committed');                // history slice not flipped: its legacy writer still commits
  db.prepare("UPDATE personal_authority SET mode='open' WHERE slice='history'").run();
  assert.equal(legacyWrite('history').startsWith('refused'), true); // after its own flip it is excluded too
  db.prepare("DELETE FROM personal_authority WHERE slice='history'").run();
});
check('S15 terminal disposition = candidate state + operation-history assertion (+ stage guards) in one batch; the rating fact is a separate preceding idempotent effect; a stale history refuses the disposition whole; replay after commit is refused', () => {
  addFilm('film:8'); db.prepare("INSERT INTO personal_rated_candidate VALUES('sha1','lidX','admitting',1)").run(); db.prepare("INSERT INTO personal_operation_history VALUES('admission:lid:lidX',2)").run();
  assert.equal(write({ film: 'film:8', kind: 'rating', value: 9, observedAt: T, source: 'export', observationId: 'imp1' }).batch, 'committed'); // preceding effect, by observation id
  const settle = (expected) => batch(() => {
    stageGuards({ legacyGen: db.prepare('SELECT generation g FROM legacy_authority').get().g });
    guard(`(SELECT applied FROM personal_operation_history WHERE op_key='admission:lid:lidX')=:e`, { e: expected });
    db.prepare(`UPDATE personal_rated_candidate SET state='verified', row_version=row_version+1 WHERE archive_sha='sha1' AND lid='lidX' AND row_version=1`).run();
    guard('changes()=1', {});
    db.prepare(`UPDATE personal_operation_history SET applied=applied+1 WHERE op_key='admission:lid:lidX'`).run();
  });
  assert.equal(settle(1).startsWith('refused'), true); assert.equal(db.prepare("SELECT state FROM personal_rated_candidate WHERE lid='lidX'").get().state, 'admitting');
  assert.equal(settle(2), 'committed'); assert.equal(settle(3).startsWith('refused'), true);
  assert.equal(write({ film: 'film:8', kind: 'rating', value: 9, observedAt: T, source: 'export', observationId: 'imp1' }).outcome, 'unchanged'); // lost response after the fact: replay adds nothing
});
check('S16 chunk settlement is assertion-based over idempotent per-film batches: facts precede the receipt; lost response and replay add nothing; a receipt that claims an unwritten item is refused whole', () => {
  for (const f of ['film:k1', 'film:k2']) addFilm(f);
  const items = [{ film: 'film:k1', kind: 'rating', value: 6, observedAt: T, source: 'export', observationId: 'k1' }, { film: 'film:k2', kind: 'rating', value: 7, observedAt: T, source: 'export', observationId: 'k2' }];
  for (const o of items) write(o);                                           // per-item fact batches (committed before the receipt)
  for (const o of items) assert.equal(write(o).outcome, 'unchanged');        // lost response, replay: no new history
  assert.equal(hist('film:k1').length, 1);
  db.prepare("INSERT INTO personal_receipt VALUES('chunk:sha1:0',0,'open')").run();
  const receipt = (expectedItems) => batch(() => {
    stageGuards({ legacyGen: db.prepare('SELECT generation g FROM legacy_authority').get().g });
    db.prepare("UPDATE personal_receipt SET write_attempts=write_attempts+1 WHERE op_key='chunk:sha1:0'").run();
    guard(`(SELECT count(*) FROM personal_fact WHERE observation_id IN ('k1','k2'))=:n`, { n: expectedItems });
    db.prepare("UPDATE personal_receipt SET state='terminal' WHERE op_key='chunk:sha1:0' AND state='open'").run(); guard('changes()=1', {});
  });
  assert.equal(receipt(3).startsWith('refused'), true);                      // a receipt claiming an item that was never written is refused whole
  assert.equal(receipt(2), 'committed'); assert.equal(receipt(2).startsWith('refused'), true);
});
const T_TABLES = ['personal_fact', 'personal_scan_floor', 'personal_fact_history', 'personal_viewing', 'personal_source_observation', 'personal_lineage'];
const snapshot = (films) => JSON.stringify(T_TABLES.map((t) => db.prepare(`SELECT * FROM ${t} WHERE ${t === 'personal_lineage' ? 'film_id' : t === 'personal_fact_history' ? 'origin_film_id' : t === 'personal_source_observation' ? "COALESCE(film_id,'')" : 'film_id'} IN (${films.map(() => '?').join(',')}) ORDER BY 1,2,3`).all(...films)));
function merge(L, W) {
  db.exec('BEGIN'); try {
    const rid = Number(db.prepare('INSERT INTO personal_reassignment(from_film,to_film) VALUES(?,?)').run(L, W).lastInsertRowid);
    const item = db.prepare('INSERT INTO personal_reassignment_item(reassignment_id,tbl,k1,k2,from_film,to_film,rev_at_move) VALUES(?,?,?,?,?,?,?)');
    for (const kind of ['rating', 'watched']) {
      const l = db.prepare('SELECT * FROM personal_fact WHERE film_id=? AND kind=?').get(L, kind), w = db.prepare('SELECT * FROM personal_fact WHERE film_id=? AND kind=?').get(W, kind);
      if (!l) continue;
      const disp = (row) => db.prepare('INSERT INTO personal_displaced VALUES(?,?,?,?,?)').run(rid, 'fact', row.film_id, kind, JSON.stringify(row));
      if (w && compare(rowObs(l), rowObs(w)) <= 0) { disp(l); db.prepare('DELETE FROM personal_fact WHERE film_id=? AND kind=?').run(L, kind); item.run(rid, 'fact', kind, 'displaced', L, W, w.rev); continue; }
      if (w) { disp(w); db.prepare('DELETE FROM personal_fact WHERE film_id=? AND kind=?').run(W, kind); }
      db.prepare('UPDATE personal_fact SET film_id=? WHERE film_id=? AND kind=?').run(W, L, kind); item.run(rid, 'fact', kind, w ? 'won' : 'moved', L, W, l.rev);
    }
    for (const kind of ['rating', 'watched']) { const fl = db.prepare('SELECT * FROM personal_scan_floor WHERE film_id=? AND kind=?').get(L, kind);
      if (!fl) continue; const wf = db.prepare('SELECT 1 FROM personal_scan_floor WHERE film_id=? AND kind=?').get(W, kind);
      if (wf) { db.prepare('INSERT INTO personal_displaced VALUES(?,?,?,?,?)').run(rid, 'floor', L, kind, JSON.stringify(fl)); db.prepare('DELETE FROM personal_scan_floor WHERE film_id=? AND kind=?').run(L, kind); item.run(rid, 'floor', kind, 'displaced', L, W, null); }
      else { db.prepare('UPDATE personal_scan_floor SET film_id=? WHERE film_id=? AND kind=?').run(W, L, kind); item.run(rid, 'floor', kind, 'moved', L, W, null); } }
    for (const h of db.prepare('SELECT event_id FROM personal_fact_history WHERE film_id=?').all(L)) { item.run(rid, 'history', String(h.event_id), '', L, W, null); db.prepare('UPDATE personal_fact_history SET film_id=? WHERE event_id=?').run(W, h.event_id); }
    for (const v of db.prepare('SELECT viewing_key FROM personal_viewing WHERE film_id=?').all(L)) { item.run(rid, 'viewing', v.viewing_key, '', L, W, null); db.prepare('UPDATE personal_viewing SET film_id=? WHERE film_id=? AND viewing_key=?').run(W, L, v.viewing_key); }
    for (const s of db.prepare('SELECT source_key,kind,observation_id FROM personal_source_observation WHERE film_id=?').all(L)) { item.run(rid, 'source', s.source_key, s.kind + '|' + s.observation_id, L, W, null); db.prepare('UPDATE personal_source_observation SET film_id=? WHERE source_key=? AND kind=? AND observation_id=?').run(W, s.source_key, s.kind, s.observation_id); }
    for (const l of db.prepare('SELECT legacy_key FROM personal_lineage WHERE film_id=?').all(L)) { item.run(rid, 'lineage', l.legacy_key, '', L, W, null); db.prepare('UPDATE personal_lineage SET film_id=? WHERE legacy_key=?').run(W, l.legacy_key); }
    db.exec('COMMIT'); return rid;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
function split(rid) { // inverse of the ledger entry; post-merge writes are respected, never guessed
  const { from_film: L, to_film: W } = db.prepare('SELECT * FROM personal_reassignment WHERE id=?').get(rid);
  const items = db.prepare('SELECT * FROM personal_reassignment_item WHERE reassignment_id=?').all(rid);
  const lineageMoved = new Set(items.filter((i) => i.tbl === 'lineage').map((i) => i.k1.replace(/^(lb|tmdb)-/, (m) => (m === 'lb-' ? 'letterboxd:' : 'tmdb:'))));
  for (const i of items.filter((x) => x.tbl === 'fact')) { // fail closed on a post-merge write whose source identity belongs to the moved Film
    const cur = db.prepare('SELECT * FROM personal_fact WHERE film_id=? AND kind=?').get(W, i.k1);
    if (cur && cur.rev !== i.rev_at_move && cur.source_key && lineageMoved.has(cur.source_key)) return { refused: 'needs_owner', kind: i.k1 };
  }
  db.exec('BEGIN'); try {
    const rev = db.prepare('INSERT INTO personal_reassignment(from_film,to_film,reverses_id) VALUES(?,?,?)').run(W, L, rid).lastInsertRowid;
    const item = db.prepare('INSERT INTO personal_reassignment_item(reassignment_id,tbl,k1,k2,from_film,to_film) VALUES(?,?,?,?,?,?)');
    for (const i of items) {
      if (i.tbl === 'fact') {
        const cur = db.prepare('SELECT * FROM personal_fact WHERE film_id=? AND kind=?').get(W, i.k1);
        const dRows = db.prepare("SELECT * FROM personal_displaced WHERE reassignment_id=? AND tbl='fact' AND k=?").all(rid, i.k1);
        if (i.k2 === 'displaced') { for (const d of dRows) { const row = JSON.parse(d.row_json); db.prepare('INSERT INTO personal_fact SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE 1').run(row.film_id, row.kind, row.value, row.observed_at, row.source, row.source_ref, row.source_key, row.ingested_at, row.observation_id, row.effective_on, row.rev); } }
        else { if (cur && cur.rev === i.rev_at_move) db.prepare('UPDATE personal_fact SET film_id=? WHERE film_id=? AND kind=?').run(L, W, i.k1); for (const d of dRows) { const row = JSON.parse(d.row_json); db.prepare('INSERT OR IGNORE INTO personal_fact SELECT ?,?,?,?,?,?,?,?,?,?,?').run(row.film_id, row.kind, row.value, row.observed_at, row.source, row.source_ref, row.source_key, row.ingested_at, row.observation_id, row.effective_on, row.rev); } }
      } else if (i.tbl === 'floor') {
        if (i.k2 === 'displaced') { const d = db.prepare("SELECT row_json FROM personal_displaced WHERE reassignment_id=? AND tbl='floor' AND k=?").get(rid, i.k1); const r = JSON.parse(d.row_json); db.prepare('INSERT INTO personal_scan_floor VALUES(?,?,?,?,?,?,?,?)').run(r.film_id, r.kind, r.value, r.observed_at, r.source, r.source_ref, r.observation_id, r.scan_id); }
        else db.prepare('UPDATE personal_scan_floor SET film_id=? WHERE film_id=? AND kind=?').run(L, W, i.k1);
      } else if (i.tbl === 'history') { item.run(rev, 'history', i.k1, '', W, L); db.prepare('UPDATE personal_fact_history SET film_id=? WHERE event_id=?').run(L, Number(i.k1)); }
      else if (i.tbl === 'viewing') db.prepare('UPDATE personal_viewing SET film_id=? WHERE film_id=? AND viewing_key=?').run(L, W, i.k1);
      else if (i.tbl === 'source') { const [k, o] = i.k2.split('|'); db.prepare('UPDATE personal_source_observation SET film_id=? WHERE source_key=? AND kind=? AND observation_id=?').run(L, i.k1, k, o); }
      else if (i.tbl === 'lineage') db.prepare('UPDATE personal_lineage SET film_id=? WHERE legacy_key=?').run(L, i.k1);
    }
    db.prepare('DELETE FROM personal_displaced WHERE reassignment_id=?').run(rid);
    db.exec('COMMIT'); return { ok: true };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
const seedMerge = (a, b) => {
  addFilm(a); addFilm(b);
  write({ film: a, kind: 'rating', value: 6, observedAt: T, source: 'film_page', sourceKey: 'letterboxd:' + a, observationId: a + '-r' });
  write({ film: b, kind: 'rating', value: 8, observedAt: T + 10, source: 'film_page', sourceKey: 'letterboxd:' + b, observationId: b + '-r' });
  write({ film: b, kind: 'watched', value: 1, observedAt: T + 10, source: 'diary', observationId: b + '-w' });
  floor(a, 'rating', 5, T + 3, a + '-fl'); floor(b, 'rating', 7, T + 4, b + '-fl');
  db.prepare("INSERT INTO personal_viewing VALUES(?,?,?,?,?,?)").run(a, 'viewing:1', '2026-01-01', 6, 0, 1);
  db.prepare("INSERT INTO personal_lineage VALUES(?,?,?)").run('lb-' + a, a, 'm9'); db.prepare("INSERT INTO personal_lineage VALUES(?,?,?)").run('lb-' + b, b, 'm9');
  db.prepare("INSERT INTO personal_source_observation VALUES(?,?,?,?,?,?,?,NULL,NULL,?,?)").run('letterboxd:' + a, 'letterboxd:' + a, 'rating', 'so-' + a, 6, T, 'diary', 'attributed', a);
};
check('S17 history content is immutable and its holder changes only through a ledger row (UPDATE of content, DELETE and an unledgered holder move all abort)', () => {
  addFilm('film:i1'); write({ film: 'film:i1', kind: 'rating', value: 6, observedAt: T, source: 'film_page', observationId: 'i1' });
  for (const sql of ["UPDATE personal_fact_history SET value=9 WHERE origin_film_id='film:i1'", "DELETE FROM personal_fact_history WHERE origin_film_id='film:i1'", "UPDATE personal_fact_history SET film_id='film:zzz' WHERE origin_film_id='film:i1'"])
    assert.throws(() => db.exec(sql), /history_immutable/);
});
check('S18 merge then immediate split restores every moved row exactly (facts, floors, history holders, viewings, lineage, source observations, displaced rows)', () => {
  seedMerge('film:m1', 'film:m2'); const before = snapshot(['film:m1', 'film:m2']);
  const rid = merge('film:m1', 'film:m2');
  assert.equal(db.prepare("SELECT count(*) c FROM personal_fact WHERE film_id='film:m1'").get().c, 0); assert.equal(fact('film:m2', 'rating').value, 8);
  assert.equal(db.prepare("SELECT count(*) c FROM personal_fact_history WHERE film_id='film:m1'").get().c, 0);
  assert.equal(db.prepare("SELECT origin_film_id o FROM personal_fact_history WHERE film_id='film:m2' AND origin_film_id='film:m1'").get().o, 'film:m1'); // provenance keeps its origin
  assert.equal(split(rid).ok, true); assert.equal(snapshot(['film:m1', 'film:m2']), before);
});
check('S19 split after a post-merge write: a write of the surviving Film is kept, the other Film is restored; a write whose source identity belongs to the moved Film fails closed (needs_owner)', () => {
  seedMerge('film:n1', 'film:n2'); const rid = merge('film:n1', 'film:n2');
  write({ film: 'film:n2', kind: 'rating', value: 10, observedAt: T + 99, source: 'owner', sourceKey: 'letterboxd:film:n2', observationId: 'n2-post' });
  assert.equal(split(rid).ok, true); assert.equal(fact('film:n2', 'rating').value, 10); assert.equal(fact('film:n1', 'rating').value, 6);
  seedMerge('film:p1', 'film:p2'); const rid2 = merge('film:p1', 'film:p2');
  write({ film: 'film:p2', kind: 'rating', value: 3, observedAt: T + 99, source: 'owner', sourceKey: 'letterboxd:film:p1', observationId: 'p1-post' });
  assert.deepEqual(split(rid2), { refused: 'needs_owner', kind: 'rating' });
});
// Source classification at ingestion: the same observation id is a duplicate; two observations of ONE immutable source record (same source, source ref, fact and observed time)
// with different values are ordered corrections when the source supplies a distinguishing read time (diary ingestedAt, ADR 0067) and CONTRADICTORY evidence otherwise (both held as conflict, no guessed winner).
function ingest(o) {
  const exists = db.prepare('SELECT 1 FROM personal_source_observation WHERE source_key=? AND kind=? AND observation_id=?').get(o.sourceKey, o.kind, o.observationId);
  if (exists) return 'duplicate';
  const group = db.prepare('SELECT * FROM personal_source_observation WHERE source_key=? AND kind=? AND source=? AND source_ref IS ? AND observed_at=?').all(o.sourceKey, o.kind, o.source, o.sourceRef ?? null, o.observedAt);
  const ordered = (r) => o.source === 'diary' && (r.ingested_at ?? null) !== (o.ingestedAt ?? null); // ADR 0067: distinct read times order, and a known read time beats a missing one
  const ins = (status) => db.prepare('INSERT INTO personal_source_observation VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(o.sourceKey, o.extKey, o.kind, o.observationId, o.value ?? null, o.observedAt, o.source, o.sourceRef ?? null, o.ingestedAt ?? null, status, o.film);
  const contradicts = group.filter((r) => r.value !== (o.value ?? null) && !ordered(r));
  if (contradicts.length) { for (const r of contradicts) db.prepare("UPDATE personal_source_observation SET status='conflict' WHERE source_key=? AND kind=? AND observation_id=?").run(r.source_key, r.kind, r.observation_id); ins('conflict'); return 'conflict'; }
  ins('attributed');
  write({ film: o.film, kind: o.kind, value: o.value, observedAt: o.observedAt, source: o.source, sourceRef: o.sourceRef, sourceKey: o.sourceKey, ingestedAt: o.ingestedAt, observationId: o.observationId });
  return 'applied';
}
check('S20 reconciliation classification: a Diary reread is a duplicate; a later-read correction on the same watched date is an ordered valid observation (fact and history follow the comparator, coverage stays complete); an actual contradictory duplicate of one source record is held as conflict with no guessed winner', () => {
  addFilm('film:d1', 'letterboxd:ddd');
  const diary = (id, v, ing) => ({ film: 'film:d1', sourceKey: 'letterboxd:ddd', extKey: 'letterboxd:ddd', kind: 'rating', value: v, observedAt: T, source: 'diary', sourceRef: 'entry-1', ingestedAt: ing, observationId: id });
  assert.equal(ingest(diary('d-a', 6, 100)), 'applied');
  assert.equal(ingest(diary('d-a', 6, 300)), 'duplicate');                                  // the same observation reread later: nothing changes
  assert.equal(ingest(diary('d-b', 8, 200)), 'applied');                                    // same date, later read, changed rating: an ordered correction
  assert.equal(fact('film:d1', 'rating').value, 8); assert.deepEqual(hist('film:d1').map((x) => [x.entry_kind, x.value]), [['first_observed', 6], ['changed', 8]]);
  assert.equal(readPersonal('film:d1').coverage.state, 'complete');
  addFilm('film:d2', 'letterboxd:ddd2');
  const arch = (id, v) => ({ film: 'film:d2', sourceKey: 'letterboxd:ddd2', extKey: 'letterboxd:ddd2', kind: 'rating', value: v, observedAt: T, source: 'export', sourceRef: 'row-17', observationId: id });
  assert.equal(ingest(arch('e-a', 6)), 'applied'); assert.equal(ingest(arch('e-b', 8)), 'conflict');   // one archive row cannot hold two values: both held
  const states = db.prepare("SELECT status FROM personal_source_observation WHERE source_key='letterboxd:ddd2' ORDER BY observation_id").all().map((r) => r.status);
  assert.deepEqual(states, ['conflict', 'conflict']); assert.equal(fact('film:d2', 'rating').value, 6); // the conflicting second value never reached the writer
  const r = readPersonal('film:d2'); assert.equal(r.coverage.state, 'conflict'); assert.equal(r.firstWatchCandidate, false);
  addFilm('film:d3', 'letterboxd:ddd3');
  const noIng = (id, v) => ({ film: 'film:d3', sourceKey: 'letterboxd:ddd3', extKey: 'letterboxd:ddd3', kind: 'rating', value: v, observedAt: T, source: 'diary', sourceRef: 'entry-9', observationId: id });
  assert.equal(ingest(noIng('n-a', 4)), 'applied'); assert.equal(ingest(noIng('n-b', 2)), 'conflict');     // diary rows without a distinguishing read time are not ordered by guess
  for (const [film, first, second] of [['film:d4', null, 200], ['film:d5', 200, null]]) {   // one read time known, one missing, both arrival orders
    addFilm(film, 'letterboxd:' + film);
    const row = (id, v, ing) => ({ film, sourceKey: 'letterboxd:' + film, extKey: 'letterboxd:' + film, kind: 'rating', value: v, observedAt: T, source: 'diary', sourceRef: 'entry-5', ingestedAt: ing, observationId: id });
    const a = ingest(row('m-' + film + '-1', first === null ? 4 : 8, first)), b = ingest(row('m-' + film + '-2', second === null ? 4 : 8, second));
    assert.deepEqual([a, b], ['applied', 'applied']);                                              // never a conflict: the retained comparator orders them
    assert.equal(fact(film, 'rating').value, 8);                                                  // the observation WITH a read time wins in both arrival orders
    assert.equal(readPersonal(film).coverage.state, 'complete');
  }
  assert.deepEqual(hist('film:d4').map((x) => x.entry_kind), ['first_observed', 'changed']); assert.deepEqual(hist('film:d5').map((x) => x.entry_kind), ['first_observed']);
});
check('S21 coverage per Film: an open source observation for one of its external ids makes the read partial (not a first-watch candidate); a held stage is unavailable', () => {
  addFilm('film:v1', 'letterboxd:vvv'); db.prepare("INSERT INTO personal_source_observation VALUES('letterboxd:vvv','letterboxd:vvv','rating','sv1',6,?,'diary',NULL,NULL,'pending',NULL)").run(T);
  const r = readPersonal('film:v1'); assert.equal(r.coverage.state, 'partial'); assert.equal(r.firstWatchCandidate, false);
  db.prepare("UPDATE personal_authority SET mode='held' WHERE slice='facts'").run(); assert.deepEqual(readPersonal('film:2'), { coverage: { state: 'unavailable', reason: 'stage_not_open' } });
  db.prepare("UPDATE personal_authority SET mode='open' WHERE slice='facts'").run();
});
check('S22 incomplete or inconsistent baseline manifest fails closed; accounting identity input = attributed + duplicate + pending/conflict + excluded', () => {
  const plan = (m) => { const s = m.attributed + m.duplicate + m.pending + m.conflict + m.excluded; if (s !== m.input) throw new Error('accounting_mismatch'); if (!m.complete) throw new Error('manifest_incomplete'); return 'ok'; };
  assert.equal(plan({ input: 10, attributed: 6, duplicate: 1, pending: 2, conflict: 1, excluded: 0, complete: true }), 'ok');
  assert.throws(() => plan({ input: 10, attributed: 6, duplicate: 1, pending: 2, conflict: 0, excluded: 0, complete: true }), /accounting_mismatch/);
  assert.throws(() => plan({ input: 10, attributed: 10, duplicate: 0, pending: 0, conflict: 0, excluded: 0, complete: false }), /manifest_incomplete/);
});

// ---- Ever-listed evidence for Finds (ADR 0246 7.1). Film retention (ADR 0173) is a current-state record behind a scan watermark and cannot carry history; the change journal and snapshots are pruned;
// the admission ledger is durable but is source WORK state. Evidence is a separate Watchlist-domain fact keyed by the raw source key, captured in the publish batch and seeded once from every durable witness.
// These stand-ins model the DESIGN of the capture, seed, catch-up and seal; they are not the production publisher (its CAS, classifyPublish and fences are named, not exercised).
const EVER_SQL = "SELECT EXISTS(SELECT 1 FROM film_external_id x JOIN watchlist_listing_evidence e ON e.src_key=x.ext_key WHERE x.film_id=:f) AS v";
const marker = () => db.prepare('SELECT * FROM listing_evidence_marker WHERE id=1').get();
const ptr = () => db.prepare('SELECT version v, snapshot_id s FROM watchlist_pointer WHERE id=1').get();
const everListed = (film) => { const m = marker(); if (!m || m.mode !== 'sealed') throw new Error('evidence_unavailable'); if (m.captured_through !== ptr().v) throw new Error('evidence_lag');   // bounded marker/pointer check on every read, never a historical scan
  return db.prepare(EVER_SQL).get({ f: film }).v === 1; }; // a missing or unsealed capability is never an empty set
// ADR 0173 retention in miniature (state with a scan watermark): a transition older than the watermark is stale, an unchanged boolean is a no-op.
function retain(film, watchlist, observedAt) {
  const wm = db.prepare('SELECT observed_at o FROM film_retention_scan WHERE id=1').get().o;
  if (observedAt < wm) return 'stale';
  const cur = db.prepare('SELECT * FROM film_retention WHERE film_id=?').get(film);
  if (cur && cur.watchlist === watchlist) return 'noop';
  if (cur && observedAt <= cur.observed_at) return 'stale';
  db.prepare('INSERT OR REPLACE INTO film_retention VALUES(?,?,?)').run(film, watchlist, observedAt); return 'written';
}
// The Watchlist publish batch: pointer CAS on the expected version, snapshot and member rows, ledger insert for added ids and, when the capability is present and the writer is the new code, ONE set-based evidence
// statement over the staged members plus captured_through, guarded by the capability generation. The same ordered list writes nothing (no_change), as today. A stale publisher (wrong expected version) is refused whole.
function publish(sid, observedAt, lids, { expect = null, newWriter = true } = {}) {
  const cur = ptr(), before = new Set(cur.s ? db.prepare('SELECT lid FROM watchlist_snap_member WHERE snapshot_id=?').all(cur.s).map((r) => r.lid) : []);
  if (lids.length === before.size && lids.every((l) => before.has(l))) return 'no_change';
  const m = marker(), v = cur.v + 1, expectV = expect ?? cur.v;
  return batch(() => {
    if (db.prepare('SELECT version v FROM watchlist_pointer WHERE id=1').get().v !== expectV) throw new Error('conflict: pointer version');
    if (newWriter && m && db.prepare('SELECT generation g FROM listing_evidence_marker WHERE id=1').get().g !== m.generation) throw new Error('conflict: capability generation');
    if (newWriter && m && m.captured_through !== cur.v) throw new Error('prefix: captured_through is a contiguous prefix; catch-up first');   // never advance past a missed predecessor
    for (const l of lids) db.prepare('INSERT INTO watchlist_snap_member VALUES(?,?)').run(sid, l);
    if (newWriter && m) {                                                                                       // evidence and the prefix advance come BEFORE the snapshot insert the trigger checks
      db.prepare("INSERT OR IGNORE INTO watchlist_listing_evidence SELECT 'letterboxd:'||lid,'publication',?,? FROM watchlist_snap_member WHERE snapshot_id=?").run(observedAt, sid, sid);
      db.prepare('UPDATE listing_evidence_marker SET captured_through=? WHERE id=1').run(v);
    }
    db.prepare('INSERT INTO watchlist_snap VALUES(?,?,?)').run(sid, v, observedAt);
    db.prepare('UPDATE watchlist_pointer SET version=?, snapshot_id=? WHERE id=1').run(v, sid);
    for (const l of lids) if (!before.has(l)) db.prepare("INSERT INTO watchlist_ledger VALUES(?,'pending',?) ON CONFLICT(lid) DO NOTHING").run(l, sid);
  });
}
const prune = () => { db.prepare("DELETE FROM watchlist_snap_member WHERE snapshot_id<>(SELECT snapshot_id FROM watchlist_pointer WHERE id=1)").run(); db.prepare("DELETE FROM watchlist_snap WHERE snapshot_id<>(SELECT snapshot_id FROM watchlist_pointer WHERE id=1)").run(); };
const activate = () => db.prepare("INSERT INTO listing_evidence_marker VALUES(1,'capture',1,?)").run(ptr().v);   // capture starts at the pinned pointer version
// The one-time seed: set-based, create-only, first recorded witness wins, ordered so that witnesses with a real observed time come first; every statement is bounded by the pinned pointer version.
function seed() {
  const v0 = ptr().v;
  return batch(() => {
    db.prepare("INSERT OR IGNORE INTO watchlist_listing_evidence SELECT src_key,'legacy_fact',observed_at,'legacy' FROM legacy_watchlist_fact").run();
    db.prepare("INSERT OR IGNORE INTO watchlist_listing_evidence SELECT 'letterboxd:'||m.lid,'retained_member',s.observed_at,s.snapshot_id FROM watchlist_snap_member m JOIN watchlist_snap s ON s.snapshot_id=m.snapshot_id WHERE s.version<=? ORDER BY s.version").run(v0);
    db.prepare("INSERT OR IGNORE INTO watchlist_listing_evidence SELECT 'letterboxd:'||lid,'ledger',NULL,state FROM watchlist_ledger").run();   // observed time unknown: the ledger first_seen fields are mutable and are not a timestamp
  });
}
const UNACCOUNTED = "SELECT count(*) c FROM (SELECT 'letterboxd:'||lid k FROM watchlist_ledger UNION SELECT 'letterboxd:'||lid FROM watchlist_snap_member UNION SELECT src_key FROM legacy_watchlist_fact) u WHERE k NOT IN (SELECT src_key FROM watchlist_listing_evidence)";
const unaccounted = () => db.prepare(UNACCOUNTED).get().c;
const seal = () => batch(() => {
  const m = marker(), p = ptr();
  if (!m || m.captured_through !== p.v) throw new Error('capture_lags: a publication bypassed capture');
  if (unaccounted() > 0) throw new Error('parity_gap: a durable witness has no evidence');
  db.prepare("UPDATE listing_evidence_marker SET mode='sealed', generation=generation+1 WHERE id=1").run();
});
const catchUp = () => batch(() => { const p = ptr(); db.prepare("INSERT OR IGNORE INTO watchlist_listing_evidence SELECT 'letterboxd:'||m.lid,'retained_member',s.observed_at,s.snapshot_id FROM watchlist_snap_member m JOIN watchlist_snap s ON s.snapshot_id=m.snapshot_id WHERE s.version>(SELECT captured_through FROM listing_evidence_marker WHERE id=1) ORDER BY s.version").run();
  db.prepare("INSERT OR IGNORE INTO watchlist_listing_evidence SELECT 'letterboxd:'||lid,'ledger',NULL,state FROM watchlist_ledger").run(); db.prepare('UPDATE listing_evidence_marker SET captured_through=? WHERE id=1').run(p.v); });
const witness = (k) => db.prepare('SELECT witness w, witnessed_at t FROM watchlist_listing_evidence WHERE src_key=?').get(k);
check('S23 a historical observation older than a nonzero retention watermark is stale in Film retention (nothing reset or faked) but is carried by listing evidence with the legacy fact\'s real observed time; the watermark is untouched', () => {
  addFilm('film:w1', 'letterboxd:w1'); addFilm('film:w2', 'letterboxd:w2');
  db.prepare("UPDATE film_retention_scan SET observed_at=? WHERE id=1").run(T + 1000);
  assert.equal(retain('film:w1', 0, T - 100), 'stale'); assert.equal(db.prepare("SELECT count(*) c FROM film_retention WHERE film_id='film:w1'").get().c, 0);
  db.prepare("INSERT INTO legacy_watchlist_fact VALUES('letterboxd:w1',0,?)").run(T - 100);
  activate(); assert.deepEqual(seed(), 'committed'); assert.equal(seed(), 'committed');                  // create-only and idempotent
  assert.deepEqual({ ...witness('letterboxd:w1') }, { w: 'legacy_fact', t: T - 100 });
  assert.equal(db.prepare("SELECT observed_at o FROM film_retention_scan WHERE id=1").get().o, T + 1000);
  db.prepare("UPDATE film_retention_scan SET observed_at=0 WHERE id=1").run();
  assert.equal(seal(), 'committed'); assert.equal(everListed('film:w1'), true); assert.equal(everListed('film:w2'), false);
});
check('S24 after the seal, with the retention writer closed: a listed id is witnessed in the publish batch, removed, snapshots pruned, and still excluded; the same ordered list writes nothing; a stale publisher is refused whole and writes no evidence; a lost response is read back, never re-executed; a later re-add keeps the first witness', () => {
  addFilm('film:w3', 'letterboxd:w3'); addFilm('film:w6', 'letterboxd:w6');
  assert.equal(publish('snap1', T, ['w3']), 'committed'); assert.equal(publish('snap1b', T, ['w3']), 'no_change');
  assert.equal(publish('snap2', T + 10, []), 'committed'); prune();
  assert.equal(db.prepare("SELECT count(*) c FROM film_retention WHERE film_id='film:w3'").get().c, 0);   // retention never ran
  assert.equal(everListed('film:w3'), true); assert.equal(everListed('film:w6'), false);
  const before = db.prepare('SELECT count(*) c FROM watchlist_listing_evidence').get().c;
  assert.match(publish('stale', T + 20, ['w6'], { expect: ptr().v - 1 }), /^refused:conflict/);          // stale publisher: pointer CAS refuses the batch whole
  assert.equal(db.prepare('SELECT count(*) c FROM watchlist_listing_evidence').get().c, before); assert.equal(everListed('film:w6'), false);
  assert.equal(publish('snap3', T + 30, ['w6']), 'committed');                                            // the response is "lost": the batch committed
  const readback = db.prepare("SELECT 1 FROM watchlist_snap WHERE snapshot_id='snap3'").get() !== undefined; assert.equal(readback, true);   // classifyPublish reads the snapshot back and answers applied; nothing re-runs
  assert.equal(db.prepare('SELECT count(*) c FROM watchlist_listing_evidence').get().c, before + 1);
  assert.equal(publish('snap4', T + 40, ['w6', 'w3']), 'committed'); assert.equal(witness('letterboxd:w3').t, T);   // a later re-add of w3 keeps the first witness
});
check('S25 seed completeness: a departed id known only to the pruned-away history and the admission ledger, an unresolved current member with no Film, an unknown timestamp and a superseded ledger entry are all witnessed; the naive two-set parity (legacy facts and current members joined through film_external_id) reports a false zero where the keyed parity reports the gap', () => {
  db.exec("DELETE FROM watchlist_listing_evidence; DELETE FROM listing_evidence_marker; DELETE FROM watchlist_ledger; DELETE FROM watchlist_snap_member; DELETE FROM watchlist_snap; DELETE FROM legacy_watchlist_fact; UPDATE watchlist_pointer SET version=0, snapshot_id=NULL");
  publish('h1', T, ['old1', 'cur1']); publish('h2', T + 10, ['cur1']);   // old1 was listed and removed; cur1 stays a member and has no Film
  publish('h3', T + 20, ['cur1', 'back1']); db.prepare("UPDATE watchlist_ledger SET state='superseded', first_seen_snapshot_id='h9-pruned' WHERE lid='back1'").run(); prune();
  db.prepare("INSERT INTO legacy_watchlist_fact VALUES('letterboxd:lf1',1,?)").run(T - 50);
  const naive = () => db.prepare("SELECT (SELECT count(*) FROM legacy_watchlist_fact l JOIN film_external_id x ON x.ext_key=l.src_key WHERE x.ext_key NOT IN (SELECT src_key FROM watchlist_listing_evidence)) + (SELECT count(*) FROM watchlist_snap_member m JOIN film_external_id x ON x.ext_key='letterboxd:'||m.lid WHERE x.ext_key NOT IN (SELECT src_key FROM watchlist_listing_evidence)) c").get().c;
  activate(); assert.equal(naive(), 0); assert.equal(unaccounted() >= 4, true);                          // no Film exists for any of them: the naive parity claims zero, the keyed one sees the gap
  assert.equal(seed(), 'committed'); assert.equal(unaccounted(), 0); assert.equal(naive(), 0);
  assert.deepEqual({ ...witness('letterboxd:old1') }, { w: 'ledger', t: null });                          // known only to the ledger: honest unknown time, no first_seen reuse
  assert.deepEqual({ ...witness('letterboxd:cur1') }, { w: 'retained_member', t: T + 20 });               // a witness with a real time wins over the ledger
  assert.equal(witness('letterboxd:back1').w, 'retained_member'); assert.equal(witness('letterboxd:lf1').t, T - 50);
  const films = db.prepare('SELECT count(*) c FROM film').get().c; assert.equal(seal(), 'committed');
  addFilm('film:o1'); assert.equal(everListed('film:o1'), false);
  db.prepare("INSERT INTO film_external_id VALUES('film:o1','letterboxd:old1')").run(); assert.equal(everListed('film:o1'), true); // admitted later with the verified claim: covered with no write
  assert.equal(db.prepare('SELECT count(*) c FROM film').get().c, films + 1);
});
check('S26 activation and cutover: absent or unsealed capability is "unavailable", never an empty set; capture starts at the pinned version; an old-code publication in between lags captured_through so the seal is refused until the catch-up closes it; the seal also refuses a parity gap; after the seal a publication captures set-based', () => {
  db.exec("DELETE FROM watchlist_listing_evidence; DELETE FROM listing_evidence_marker; DELETE FROM watchlist_ledger; DELETE FROM watchlist_snap_member; DELETE FROM watchlist_snap; DELETE FROM legacy_watchlist_fact; UPDATE watchlist_pointer SET version=0, snapshot_id=NULL");
  addFilm('film:a1', 'letterboxd:a1'); assert.throws(() => everListed('film:a1'), /evidence_unavailable/);   // capability absent
  publish('p1', T, ['a1'], { newWriter: false });                                                         // before activation the legacy publisher runs, no evidence
  activate(); assert.throws(() => everListed('film:a1'), /evidence_unavailable/);                          // capture mode is not readable yet
  publish('p2', T + 10, ['a1', 'a2'], { newWriter: false });                                              // a stale old-code publisher after activation: no capture statement
  assert.equal(marker().captured_through < ptr().v, true); seed(); assert.match(seal(), /^refused:capture_lags/);
  db.prepare("INSERT INTO watchlist_ledger VALUES('gap1','resolved','pruned-snap')").run(); catchUp(); assert.equal(marker().captured_through, ptr().v);
  assert.equal(unaccounted(), 0); assert.equal(seal(), 'committed'); assert.equal(marker().mode, 'sealed');
  assert.equal(publish('p3', T + 20, ['a1', 'a2', 'a3']), 'committed'); assert.equal(witness('letterboxd:a3').w, 'publication'); // new code captures set-based, every staged member
  addFilm('film:a3', 'letterboxd:a3'); assert.equal(everListed('film:a3'), true); assert.equal(everListed('film:a1'), true);
  const vBefore = ptr().v;
  assert.match(publish('p4', T + 25, ['a1', 'a2', 'a3', 'a4'], { newWriter: false }), /^refused:listing_evidence_capture_required/);        // post-seal old-code publisher (restarted, reading fresh state, or a code rollback) is aborted by the database trigger, not by its own generation read
  assert.equal(ptr().v, vBefore);                                                                             // the refused publisher moved nothing
  db.prepare('UPDATE listing_evidence_marker SET captured_through=captured_through-1 WHERE id=1').run();
  assert.throws(() => everListed('film:a1'), /evidence_lag/);                                                 // lagged read fails closed on the bounded check
  assert.match(publish('p5', T + 26, ['a1', 'a2', 'a3', 'a5']), /^refused:prefix/);                           // a new publisher does not advance the prefix past a missed predecessor
  db.prepare('UPDATE listing_evidence_marker SET captured_through=captured_through+1 WHERE id=1').run(); assert.equal(everListed('film:a1'), true);
  db.prepare("INSERT INTO watchlist_ledger VALUES('late1','pending','x')").run(); assert.equal(unaccounted(), 1);   // the parity checker is a standing check, not a one-off
});

// Query plans over a synthetic population: 50k Films x 2 kinds, 50k viewings, 5k open source observations, 50k floors.
db.exec('BEGIN');
const insF = db.prepare('INSERT OR IGNORE INTO film VALUES(?)'), insE = db.prepare('INSERT OR IGNORE INTO film_external_id VALUES(?,?)');
const insP = db.prepare('INSERT OR IGNORE INTO personal_fact(film_id,kind,value,observed_at,source,observation_id) VALUES(?,?,?,?,?,?)');
const insV = db.prepare('INSERT OR IGNORE INTO personal_viewing VALUES(?,?,?,?,?,?)'), insFl = db.prepare('INSERT OR IGNORE INTO personal_scan_floor VALUES(?,?,?,?,?,?,?,?)');
const insS = db.prepare("INSERT OR IGNORE INTO personal_source_observation VALUES(?,?,'rating',?,?,?,'diary',NULL,NULL,'pending',NULL)");
for (let i = 0; i < 50_000; i++) {
  const id = 'film:s' + String(i).padStart(6, '0'); insF.run(id); insE.run(id, 'letterboxd:s' + i);
  insP.run(id, 'watched', 1, T, 'diary', 'w' + i); insP.run(id, 'rating', i % 7 === 0 ? null : 1 + (i % 10), T, 'diary', 'r' + i);
  insV.run(id, 'viewing:' + i, '2026-01-01', null, 0, 1); insFl.run(id, 'rating', 5, T, 'films_list', 's', 'f' + i, 's');
  if (i % 10 === 0) insS.run('letterboxd:p' + i, 'letterboxd:p' + i, 'so' + i, 5, T);
}
db.exec('COMMIT');
const plan = (label, sql, ...args) => { const rows = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r) => r.detail); return { label, rows, fullScan: rows.some((d) => /^SCAN (personal_|film_external_id|film_retention|watchlist_member_current|watchlist_listing_evidence)/.test(d)) }; };
const ids = Array.from({ length: 50 }, (_, i) => `'film:s${String(i).padStart(6, '0')}'`).join(',');
const plans = [
  plan('point read, both fact kinds, one Film', "SELECT kind,value,observed_at FROM personal_fact WHERE film_id='film:s000100'"),
  plan('effective state: floor point read for the writer', "SELECT observation_id FROM personal_scan_floor WHERE film_id='film:s000100' AND kind='rating'"),
  plan('batch read, 50 Films', `SELECT film_id,kind,value FROM personal_fact WHERE film_id IN (${ids})`),
  plan('keyset page over facts', "SELECT film_id,kind,value FROM personal_fact WHERE film_id > 'film:s010000' ORDER BY film_id,kind LIMIT 200"),
  plan('viewings of one Film, newest first', "SELECT viewing_key,watched_date FROM personal_viewing WHERE film_id='film:s000100' ORDER BY watched_date DESC"),
  plan('history of one Film', "SELECT entry_kind,value FROM personal_fact_history WHERE film_id='film:s000100' ORDER BY event_id"),
  plan('coverage: open source observations by the Film external ids', "SELECT status,count(*) FROM personal_source_observation WHERE status IN ('pending','conflict') AND ext_key IN (SELECT ext_key FROM film_external_id WHERE film_id='film:s000100') GROUP BY status"),
  plan('ever-listed predicate for one Film (listing evidence by its external ids)', "SELECT EXISTS(SELECT 1 FROM film_external_id x JOIN watchlist_listing_evidence e ON e.src_key=x.ext_key WHERE x.film_id='film:s000100')"),
  plan('consumed anti-join for a 200-Film candidate set (footer / Finds)', `SELECT c.id FROM (SELECT id FROM film WHERE id > 'film:s020000' ORDER BY id LIMIT 200) c WHERE NOT EXISTS (SELECT 1 FROM personal_fact p WHERE p.film_id=c.id AND ((p.kind='watched' AND p.value=1) OR (p.kind='rating' AND p.value IS NOT NULL)))`),
];
console.log('=== scenarios ===');
for (const [s, n] of results) console.log(s, n);
console.log('=== query plans (50k Films, 100k facts, 50k floors, 50k viewings, 5k open source observations, synthetic) ===');
for (const p of plans) { console.log((p.fullScan ? 'FULL-SCAN ' : 'indexed   ') + p.label); for (const d of p.rows) console.log('    ' + d); }
const failed = results.filter(([s]) => s === 'FAIL').length + plans.filter((p) => p.fullScan && !/keyset|anti-join/.test(p.label)).length;
console.log(failed ? `RESULT: ${failed} problem(s)` : 'RESULT: all scenarios passed; no unbounded scan on per-Film reads');
process.exit(failed ? 1 : 0);
```

</details>

## 9. Suspected-dead paths, verified by grep

| Path | Verdict | Evidence | What retirement needs |
| --- | --- | --- | --- |
| `ratings/migration.json` | DEAD | only `src/ratings-d1.js:30` and a test fixture | live proof that no row is held, then drop the whitelist entry |
| `facts/conflicts.json` | WRITE-ONLY | `noteConflict` at `src/letterboxd-facts.js:428`, `:552`, `:809`, `:1002`, `:1035`; no reader in `src` | check `scripts/` and Admin, then retire |
| `applyFilmsListScan` | TEST-ONLY | defined `src/letterboxd-facts.js:433`, exported `:1124`; production calls only `applyWatchlistScan`; the `films-list.json` document is still read for floors | live proof of no producer; keep floor data |
| `parseExport` | LIVE | admin `letterboxd-archive.js:322` and three operator scripts | none (kept) |
| `listDocuments` | TEST-ONLY | `tests/ratings-d1.mjs` | remove |
| `enrichment/films/*/actual.json` | CONDITIONAL | `saveActualMirror` is a no-op when ratings are ready; reads remain at `src/enrichment.js:780` and in the offline importer | remove the read after the cut set A exit |
| schema v1 `actual_rating` | OFFLINE-ONLY | only `src/prediction-repository.js` via `scripts/d1-backfill.mjs`; no Worker import | retire with the offline harness |
| migration 0055 (`ratings_view` `fact_key` index) | IN THE ACTIVE CHAIN | `migrations/README.md:59` records an apply date (live state not checked); its SQL header still says "INERT / NOT applied" (stale); serves the claim planner predicate `src/canonical-letterboxd-claim.js:118` | the index retires with `ratings_view`; the claim planner needs a replacement predicate |
| `src/ratings-seed.js` | LIVE, EMPTY STUB | used by the footer, `applyRatingsSeed` and the Finds overlay; tests inject non-empty seeds | retire with the overlay |

## 10. AIR-749 rows L1 to L10 against the pinned commit

The audit enumerates L1 to L3, L6, L7, L9 and L10 only; L4, L5 and L8 are not defined anywhere in the repository, so their mapping is UNVERIFIED. Reproduced offline at `6ae7759`: **L1** whole-document read and CAS (`readParts`, `putOwned`, `casOwned`, `src/ratings-d1.js:156`, `:266`, `:290`); **L2** the link index decoded for one alias (`resolveAlias`, `src/letterboxd-facts.js:288`, and related whole-document reads); **L3** no `film.id` in the Personal store, convergence of two records not implemented (`src/letterboxd-facts.js:~194` names it); **L6** the Diary history rewrite (`src/letterboxd-diary.js:290`, a whole-history CAS); **L7** the overlay ceiling of 20 000 (`src/ratings-d1.js:20-21`, `:359-366`); **L9** the admission documents and their 4 000 000-byte cap (`src/ratings-d1.js:47`, `:50`); **L10** admission coordinator (targeted by code, lid and id) remains compliant. No L row changed since the audit was written.

## 11. Not established

Production marker values, sizes and counts (`ratings_view` rows, `links.json` aliases, Diary history size, removal-queue length, rated-candidates documents); whether any production row exists for `ratings/migration.json`; whether the films-list scan has a producer outside the repository; the in-code bodies not fully read (`src/letterboxd-sync-effects.js`, `src/letterboxd-sync-ratings.js` and `writeRating`/`writeLidRating` in `src/letterboxd-rated-candidates.js` were read in part; `upstream-cooldown.js`, `watchlist-membership.js`, `watchlist-cutover.js`, the freeze-audit script, `identity-work.js` beyond route selection and the rated-admission domain module were not read); whether the declared slot `eventAttempts` cap of 12 is enforced; whether the admin-action `PUT`s have any marker guard; whether any pruner exists for slot rows; whether the three attempt budgets are asserted together by any test; the consumers of the `watchlist` and retention columns of `ratings_view` beyond Finds and the footer (to be inventoried before cut set A, see ADR 0246); and the D1 batch statement and size limits for a chunked terminal disposition.
