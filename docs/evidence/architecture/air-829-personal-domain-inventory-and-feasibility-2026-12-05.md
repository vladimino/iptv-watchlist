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
6. The relational model of ADR 0246 is feasible offline: the thirteen scenarios of section 8 pass and every per-Film read is an indexed search (section 8.2). This proves SQL feasibility of the model on a synthetic schema. It does not prove production sizes, batch limits or consumer behavior.

## 2. Storage units: actual owner, writer, readers, authority, target and exit

`d1/open` = the unit is served only while marker `ratings_domain_authority` is `d1` and `cutover` `open` (ADR 0084 decision 3, ADR 0162). Live marker values are unobserved.

| Unit | Actual writer (anchor) | Actual readers | Authority and fence | Target (ADR 0246) | Transition and exit |
| --- | --- | --- | --- | --- | --- |
| `facts/links.json` (alias index) | `linkFilm` `:192`, `linkAttachedPair` `:219`, `applyDiaryEvidence` `:541`, `linkTmdbOnly` `:591`, `linkLidOnly` `:283`, `commitBaselineChunk` `:965` (`src/letterboxd-facts.js`) | `readJSON(links)` at `:288`, `:293`, `:438`, `:472`, `:586`, `:665`, `:681`, `:788`, `:1001`; history readers | whole-document CAS, 5 attempts; d1/open | Retired as an identity index. Verified claims live in the Film domain (`film_external_id`); legacy keys become `personal_lineage` rows | Cut set A. Exit: zero runtime readers of `links.json`; lineage rows are read only by reconciliation tooling |
| `facts/conflicts.json` | `noteConflict` `:422` (called `:428`, `:552`, `:809`, `:1002`, `:1035`) | none found in `src` | casOwned; unbounded map | Typed conflict rows only where a conflict is a domain fact; otherwise retired | Cut set A. Write-only today: retire after proof of no reader in `scripts/` and Admin |
| `facts/films/<factKey>.json` (fact record) | `recordObservations` `:345` (callers `recordFilmFacts` `:491`, `applyDiaryEvidence` `:533`, `recordOwnerWatchedMark` `:599`, scan appliers `:433`/`:467`, `commitBaselineChunk` `:965`, `markInferredPair` `:329`, `completeAttachedLink`/`reprojectDiaryFilm` `:249`/`:817`) | `readJSON(recordKey())` at `:259`, `:297`, `:348`, `:602`, `:686`, `:792`, `:820`, `:1089`; film aggregate; film history | one document per film: `watched`, `rating`, `watchlist` observations plus `ratingHistory`; CAS plus `viewWrites` in one batch | `personal_fact` rows (one per film and kind) plus `personal_fact_history` | Cut set A. Exit: baseline parity, then documents frozen as evidence |
| `ratings_view` | `viewWrites` inside `casOwned`; `projectView` `src/ratings-d1.js:~349` (separate batch, no record-version assertion) | `overlayView` keyset pages of 300, throws `ratings_domain_unavailable` above 20 000 rows (`:18-21`, `:359-366`); `viewItems`; film aggregate SQL; `canonical-letterboxd-claim.js:118` | alias-keyed projection; `fact_key` index from migration 0055 | Retired. Current fact rows are the authority; no alias projection | Cut set A. Exit: no caller of `derivedViewIndex({ratingsOnly})`, `overlayView` removed |
| `scans/films-list.json`, `scans/watchlist.json` (+ pending) | `stagedScan`/`finishStage` `:396-413`; `applyWatchlistScan` `:467` (from `src/worker.js:1538`, `:1549`); `applyFilmsListScan` `:433` | same readers; `summaryObservations` floors `:112` | staged publication keyed by `scanId`; newer scan replaces only if `observedAt` is greater | Scan summaries kept as floor rows (data only). Watchlist facts leave Personal (ADR 0186 owns membership) | Cut set A. `applyFilmsListScan` is defined and exported with no production caller (`grep`); retire the writer after live proof that no producer exists |
| `scans/diary-identity.json` | `updateDiaryIdentity` `:858`, `ownerAction` `:907`, `admitDiaryFilm` | `readDiaryIdentity(Versioned)` `:842-846` | CAS; 200 entries plus 2000 backlog; `reservationGuard` uses `instr` over its `ratings_document` rows | `personal_diary_identity` rows with a direct reservation predicate | Cut set C (must stay SQL-visible: `reservationGuard`; commits with Watchlist ledger statements) |
| `diary/history.json` | `syncHistory` `src/letterboxd-diary.js:~255` through `mergeStoredJSON` (`src/enrichment.js:417`) | `readHistory` `~297`; `src/enrichment.js:4859-4871` reads up to 8 MB per history request | whole-history CAS per Diary page; unbounded map | `personal_viewing` rows | Cut set B. Facts do **not** derive from history today (the history argument of `ratingEvidence` is unused), so ordering is by replay, not by one transaction |
| `diary/state.json` (cursor) | `commitCursor` `~209` → `putCursor` | `readCursor` `:201` | merge-form cursor only (schemaVersion 2) | one `personal_diary_cursor` row | Cut set B; cursor stays last in the page chain |
| `enrichment/removal-rating-lookups.json` | `src/letterboxd-ratings.js` `removalPhase` `:434-520`, `diaryPhase` `~410`, `settleRemovalRefs` `:717`; `enqueueRemovalRefs` `src/enrichment.js:617-622` | `loadJSON(REMOVAL_LOOKUP_KEY)` `~555` | whole-doc CAS per claim, outcome, settle, prune; finished entries capped at 100, pending uncapped, ≤20 refs per entry; holds a **copied** `rating` | `personal_removal_lookup` rows; an outcome is an observation through the one fact writer, not a stored copy | Cut set B. Pending entries migrate; terminal entries become already-applied observations or baseline evidence |
| `ratings/run.json`, `executor.json`, `orchestration.json` | `src/letterboxd-ratings.js:189`, `:222`; `src/ratings-orchestration.js:~60-110`, `~125` | `readRun`, `readMode`, MCP `ratings_sync_status` | leased CAS; `ratingsFence` asserts executor mode and revision inside every fenced fact batch | control rows (`run`, `mode`), lease semantics unchanged | Cut set C. `orchestration.json` is mostly vestigial |
| `ratings/migration.json` | none | none | listed only in the whitelist (`src/ratings-d1.js:30`) and a test fixture | dropped | Dead key. Retire the whitelist entry after live proof that no row is held |
| `imports/<sha>/rated-candidates.json`, `chunks/<n>.{intent,receipt,candidates}.json`, `documents-manifest.json` | `src/letterboxd-rated-candidates.js`, `commitBaselineChunk`, `src/letterboxd-admission-documents.js:67-90` | readers in the same modules; `documents-manifest.json` is re-read on every document operation (`:61`, `:68`, `:96`) | ADR 0222: terminal disposition = document CAS + marker assertion + manifest assertion + operation-key history guard in one batch; 4 000 000-byte cap | `personal_rated_candidate`, `personal_import_chunk` rows | Cut set C. The terminal-disposition obligations are retained, the mechanism changes |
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

## 4. Watchlist sync to Personal causal chain

Atomic with the publish: pointer CAS, snapshot header and members, change rows, effect rows and ledger rows, in one fenced batch (`src/watchlist-d1.js:354-451`). Drained afterwards in strict version-then-effect order: `scan_facts` (receipt `facts:<scanId>`), `retention` (`retention:<scanId>:<n>`, cursor in the effect row), `removal_enqueue` (`removal:<scanId>:<n>`, held until the slot Event reference exists), optional `membership`. `completeEffect` advances `effects_drained_version` in the same batch. The base three effects have no attempt cap, so a stuck effect blocks later scans by design (`src/letterboxd-sync-watchlist.js:107`). A retention step skipped as `writer_closed` still completes and no backfill was found (UNVERIFIED).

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

A single Node 22 script (`node:sqlite`, in-memory, no repository import, no network) builds a synthetic version of the ADR 0246 model, runs thirteen scenarios and prints `EXPLAIN QUERY PLAN` for the read paths over 50 000 synthetic Films (100 000 fact rows, 50 000 viewings). The script is reproduced below; the table names are illustrative and reserve nothing. "Batch" is emulated with `BEGIN`/`COMMIT`/`ROLLBACK`: a statement that trips a `CHECK` guard rolls the whole batch back, the same pattern as `ratings_domain_cas`. **Limits:** SQLite is not D1 (no batch size, row, latency or billing limits are measured, the in-repo precedent for a single batch is ≤950 statements in `src/owner-review-d1.js:230`); the data are synthetic; the plans prove index use, not a row bound or a latency; consumer behavior (outage isolation, UI predicates) is **not** exercised here and is listed as planned in ADR 0246.

Command and result:

```bash
node --no-warnings personal-feasibility.mjs
```

### 8.2 Output (Node v22.23.5, run on 5 December 2026)

```text
=== scenarios ===
PASS S01 one Film, facts reachable by film.id; legacy aliases are lineage only
PASS S02 unknown vs explicit none vs known; missing watched is unknown, never false
PASS S03 watched true/false/unknown; explicit false with a rating keeps both facts; consumed = watched true OR rating known
PASS S04 exact replay is a no-op: no new history, rev unchanged
PASS S05 precedence at write: older observation loses; higher source rank wins at equal time; rank never beats a newer time
PASS S06 A->B->A appends a new changed entry; a same-value newer reread replaces the observation but appends no history
PASS S07 diary tie-break: same observedAt, both diary -> later ingestedAt wins; a late write of an earlier read does not replace
PASS S08 repeated same-day viewings stay distinct; rows without an id collapse to one day entry
PASS S09 stale marker generation refuses the whole batch (no fact, no history)
PASS S10 atomic terminal disposition: fact + candidate state + operation history in one batch; stale operation history rejects all of it
PASS S11 reversible merge/split with competing holders: nothing lost, split restores both Films exactly
PASS S12 incomplete or inconsistent baseline manifest fails closed; accounting identity holds
PASS S13 unattributed source observation stays out of facts until attributed (never read by film.id readers)
=== query plans (50k Films, 100k facts, 50k viewings, synthetic) ===
indexed   point read, both fact kinds, one Film
    SEARCH personal_fact USING PRIMARY KEY (film_id=?)
indexed   batch read, 50 Films
    SEARCH personal_fact USING PRIMARY KEY (film_id=?)
indexed   keyset page over facts
    SEARCH personal_fact USING PRIMARY KEY (film_id>?)
indexed   viewings of one Film, newest first
    SEARCH personal_viewing USING COVERING INDEX personal_viewing_by_date (film_id=?)
indexed   history of one fact
    SEARCH personal_fact_history USING INDEX personal_fact_history_film (film_id=? AND kind=?)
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

How to read it. S02, S03 and S13 show the three-valued reader over rows: no row is `unknown`, a row with a NULL rating is the explicit `none`, and the reader never returns `false` for a missing watched row. S05 to S07 show the comparator of ADR 0023 and ADR 0067 evaluated by SQL at write time inside one upsert, with the history entry appended only on an effective change. S09 and S10 show stale-writer rejection and the all-or-nothing terminal disposition. S11 shows a reversible merge with competing holders using a ledger and a displaced-row table. The `SCAN c` in the last plan is the 200-row candidate sub-select, each candidate is a primary-key search into `personal_fact`; it is bounded by the candidate set, not by the table.

Not demonstrated: the scan floor and `effectiveOn` semantics beyond storage, the same-day Diary multi-row rules of ADR 0067 (only key distinctness, S08), source-specific proof rules, conflict rows for equal-order different values, concurrent writers on separate connections, D1 batch limits, any production cardinality, and any consumer-side behavior.

<details>
<summary>The harness (copy to a file and run with Node 22)</summary>

```js
// AIR-829 offline feasibility harness (synthetic data, in-memory SQLite). Not a migration, not production code.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const db = new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE film(id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE personal_authority(slice TEXT PRIMARY KEY, mode TEXT NOT NULL, generation INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE personal_guard(id INTEGER PRIMARY KEY CHECK(id=1), ok INTEGER NOT NULL CHECK(ok>=1));
INSERT INTO personal_guard VALUES(1,1);
INSERT INTO personal_authority VALUES('facts','open',7);

-- Current fact state: one row per (film, kind). No row = unknown. rating value NULL = explicit "no rating".
CREATE TABLE personal_fact(
  film_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('rating','watched')),
  value INTEGER, observed_at INTEGER NOT NULL, source TEXT NOT NULL, source_rank INTEGER NOT NULL,
  ingested_at INTEGER NOT NULL DEFAULT 0, observation_id TEXT NOT NULL, effective_on TEXT, rev INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(film_id, kind),
  CHECK(kind<>'watched' OR value IN (0,1)),
  CHECK(kind<>'rating' OR value IS NULL OR value BETWEEN 1 AND 10)
) WITHOUT ROWID;

-- Append-only history: only effective changes (first / changed). Unchanged rereads append nothing.
CREATE TABLE personal_fact_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT, film_id TEXT NOT NULL, kind TEXT NOT NULL,
  change TEXT NOT NULL CHECK(change IN ('first','changed')), value INTEGER, replaced_value INTEGER, replaced_observation_id TEXT,
  observed_at INTEGER NOT NULL, source TEXT NOT NULL, observation_id TEXT NOT NULL, effective_on TEXT);
CREATE INDEX personal_fact_history_film ON personal_fact_history(film_id, kind, id);

-- Diary viewings: one row per viewing (viewing:<id>) or per day (day:<date>) when the source has no id.
CREATE TABLE personal_viewing(
  film_id TEXT NOT NULL, viewing_key TEXT NOT NULL, watched_date TEXT NOT NULL, rating_at_entry INTEGER,
  rewatch INTEGER CHECK(rewatch IS NULL OR rewatch IN (0,1)), viewings_certain INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(film_id, viewing_key)) WITHOUT ROWID;
CREATE INDEX personal_viewing_by_date ON personal_viewing(film_id, watched_date DESC);

-- Source observations that are not (yet) attributable to a verified Film. Never read by ordinary readers.
CREATE TABLE personal_source_observation(
  source_key TEXT NOT NULL, kind TEXT NOT NULL, observation_id TEXT NOT NULL, value INTEGER, observed_at INTEGER NOT NULL,
  source TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','conflict','attributed','excluded')), film_id TEXT,
  PRIMARY KEY(source_key, kind, observation_id)) WITHOUT ROWID;

-- Lineage of legacy keys (tmdb-<n>, lb-<lid>) to film.id. Lineage only: never an identity index for readers.
CREATE TABLE personal_lineage(legacy_key TEXT PRIMARY KEY, film_id TEXT NOT NULL, manifest_id TEXT NOT NULL) WITHOUT ROWID;

-- Reassignment (merge / split / revoke) ledger and displaced rows, so the move is lossless and reversible.
CREATE TABLE personal_reassignment(id INTEGER PRIMARY KEY AUTOINCREMENT, from_film TEXT NOT NULL, to_film TEXT NOT NULL, reverses_id INTEGER);
CREATE TABLE personal_reassignment_item(reassignment_id INTEGER NOT NULL, tbl TEXT NOT NULL, k1 TEXT NOT NULL, k2 TEXT NOT NULL, PRIMARY KEY(reassignment_id,tbl,k1,k2));
CREATE TABLE personal_fact_displaced(reassignment_id INTEGER NOT NULL, film_id TEXT NOT NULL, kind TEXT NOT NULL, value INTEGER, observed_at INTEGER NOT NULL,
  source TEXT NOT NULL, source_rank INTEGER NOT NULL, ingested_at INTEGER NOT NULL, observation_id TEXT NOT NULL, effective_on TEXT, rev INTEGER NOT NULL,
  PRIMARY KEY(reassignment_id,film_id,kind));

-- Control state kept relational: a rated candidate and the operation history it settles against (ADR 0222 terminal disposition).
CREATE TABLE personal_rated_candidate(archive_sha TEXT NOT NULL, lid TEXT NOT NULL, state TEXT NOT NULL, row_version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(archive_sha,lid)) WITHOUT ROWID;
CREATE TABLE personal_operation_history(op_key TEXT PRIMARY KEY, applied INTEGER NOT NULL) WITHOUT ROWID;
`);

const RANK = { owner: 4, films_list: 3, film_page: 2, watchlist: 2, export: 1, diary: 1 };
const GREATER = `(excluded.observed_at > personal_fact.observed_at OR (excluded.observed_at = personal_fact.observed_at AND (
  excluded.source_rank > personal_fact.source_rank OR (excluded.source_rank = personal_fact.source_rank AND
   CASE WHEN excluded.source='diary' AND personal_fact.source='diary'
        THEN (excluded.ingested_at > personal_fact.ingested_at OR (excluded.ingested_at = personal_fact.ingested_at AND excluded.observation_id > personal_fact.observation_id))
        ELSE excluded.observation_id > personal_fact.observation_id END))))`;

// One batch = one transaction. Any failing statement (including a tripped guard) rolls the whole batch back.
function batch(fn) { db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); return 'committed'; } catch (e) { db.exec('ROLLBACK'); return 'refused:' + e.message.split(':')[0]; } }
const guardMarker = (gen) => db.prepare(`UPDATE personal_guard SET ok = CASE WHEN EXISTS(SELECT 1 FROM personal_authority WHERE slice='facts' AND mode='open' AND generation=:gen) THEN 1 ELSE 0 END WHERE id=1`).run({ gen });

function recordStatements(o) {
  const p = { film: o.film, kind: o.kind, value: o.value ?? null, at: o.observedAt, source: o.source, rank: RANK[o.source], ing: o.ingestedAt ?? 0, oid: o.observationId, eff: o.effectiveOn ?? null };
  // history first, evaluated against the pre-state inside the same transaction
  db.prepare(`INSERT INTO personal_fact_history(film_id,kind,change,value,replaced_value,replaced_observation_id,observed_at,source,observation_id,effective_on)
   SELECT :film,:kind, CASE WHEN f.film_id IS NULL THEN 'first' ELSE 'changed' END, :value, f.value, f.observation_id, :at,:source,:oid,:eff
   FROM (SELECT 1) LEFT JOIN personal_fact f ON f.film_id=:film AND f.kind=:kind
   WHERE f.film_id IS NULL OR ((:at > f.observed_at OR (:at = f.observed_at AND (:rank > f.source_rank OR (:rank = f.source_rank AND
     CASE WHEN :source='diary' AND f.source='diary' THEN (:ing > f.ingested_at OR (:ing = f.ingested_at AND :oid > f.observation_id)) ELSE :oid > f.observation_id END))))
     AND f.value IS NOT :value)`).run(p);
  db.prepare(`INSERT INTO personal_fact(film_id,kind,value,observed_at,source,source_rank,ingested_at,observation_id,effective_on)
   VALUES(:film,:kind,:value,:at,:source,:rank,:ing,:oid,:eff)
   ON CONFLICT(film_id,kind) DO UPDATE SET value=excluded.value, observed_at=excluded.observed_at, source=excluded.source, source_rank=excluded.source_rank,
     ingested_at=excluded.ingested_at, observation_id=excluded.observation_id, effective_on=excluded.effective_on, rev=personal_fact.rev+1
   WHERE ${GREATER}`).run(p);
}
const record = (o, gen = 7) => batch(() => { guardMarker(gen); recordStatements(o); });
const fact = (film, kind) => db.prepare('SELECT value,source,observation_id,rev FROM personal_fact WHERE film_id=? AND kind=?').get(film, kind);
const hist = (film, kind) => db.prepare('SELECT change,value,replaced_value,observation_id FROM personal_fact_history WHERE film_id=? AND kind=? ORDER BY id').all(film, kind);

// Typed reader: three-valued watched, rating known/none/unknown. Absence of a row is unknown, never false.
function readPersonal(film) {
  const w = fact(film, 'watched'), r = fact(film, 'rating');
  return {
    watched: w ? w.value === 1 : 'unknown',
    rating: r ? (r.value === null ? { state: 'none' } : { state: 'known', halfStars: r.value }) : { state: 'unknown' },
    consumed: (w && w.value === 1) || (r && r.value !== null) ? true : false,
  };
}

const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name + ' :: ' + e.message]); } };
const T = 1_700_000_000_000;

check('S01 one Film, facts reachable by film.id; legacy aliases are lineage only', () => {
  db.prepare("INSERT INTO film VALUES('film:1')").run();
  db.prepare("INSERT INTO personal_lineage VALUES('lb-aaa','film:1','m1'),('tmdb-603','film:1','m1')").run();
  assert.equal(record({ film: 'film:1', kind: 'rating', value: 8, observedAt: T, source: 'film_page', observationId: 'o1' }), 'committed');
  assert.deepEqual(readPersonal('film:1').rating, { state: 'known', halfStars: 8 });
});
check('S02 unknown vs explicit none vs known; missing watched is unknown, never false', () => {
  assert.deepEqual(readPersonal('film:none-yet'), { watched: 'unknown', rating: { state: 'unknown' }, consumed: false });
  db.prepare("INSERT INTO film VALUES('film:2')").run();
  record({ film: 'film:2', kind: 'rating', value: null, observedAt: T, source: 'films_list', observationId: 'o2' });
  assert.deepEqual(readPersonal('film:2').rating, { state: 'none' });
  assert.equal(readPersonal('film:2').watched, 'unknown');
});
check('S03 watched true/false/unknown; explicit false with a rating keeps both facts; consumed = watched true OR rating known', () => {
  db.prepare("INSERT INTO film VALUES('film:3')").run();
  record({ film: 'film:3', kind: 'watched', value: 0, observedAt: T, source: 'owner', observationId: 'o3a' });
  record({ film: 'film:3', kind: 'rating', value: 6, observedAt: T + 1, source: 'film_page', observationId: 'o3b' });
  const r = readPersonal('film:3');
  assert.equal(r.watched, false); assert.deepEqual(r.rating, { state: 'known', halfStars: 6 }); assert.equal(r.consumed, true);
  db.prepare("INSERT INTO film VALUES('film:4')").run();
  record({ film: 'film:4', kind: 'rating', value: null, observedAt: T, source: 'films_list', observationId: 'o4' });
  assert.equal(readPersonal('film:4').consumed, false); // explicit none and watched unknown: still a first-watch candidate
});
check('S04 exact replay is a no-op: no new history, rev unchanged', () => {
  const before = fact('film:1', 'rating'), n = hist('film:1', 'rating').length;
  record({ film: 'film:1', kind: 'rating', value: 8, observedAt: T, source: 'film_page', observationId: 'o1' });
  assert.deepEqual(fact('film:1', 'rating'), before); assert.equal(hist('film:1', 'rating').length, n);
});
check('S05 precedence at write: older observation loses; higher source rank wins at equal time; rank never beats a newer time', () => {
  record({ film: 'film:1', kind: 'rating', value: 2, observedAt: T - 1000, source: 'owner', observationId: 'old-owner' });
  assert.equal(fact('film:1', 'rating').value, 8);
  record({ film: 'film:1', kind: 'rating', value: 10, observedAt: T, source: 'owner', observationId: 'own-eq' });
  assert.equal(fact('film:1', 'rating').value, 10);
  record({ film: 'film:1', kind: 'rating', value: 4, observedAt: T + 5, source: 'export', observationId: 'newer-export' });
  assert.equal(fact('film:1', 'rating').value, 4);
});
check('S06 A->B->A appends a new changed entry; a same-value newer reread replaces the observation but appends no history', () => {
  db.prepare("INSERT INTO film VALUES('film:5')").run();
  for (const [i, v] of [[1, 6], [2, 8], [3, 6]]) record({ film: 'film:5', kind: 'rating', value: v, observedAt: T + i, source: 'film_page', observationId: 'a' + i });
  assert.deepEqual(hist('film:5', 'rating').map((h) => h.value), [6, 8, 6]);
  record({ film: 'film:5', kind: 'rating', value: 6, observedAt: T + 9, source: 'film_page', observationId: 'a9' });
  assert.equal(hist('film:5', 'rating').length, 3); assert.equal(fact('film:5', 'rating').observation_id, 'a9');
});
check('S07 diary tie-break: same observedAt, both diary -> later ingestedAt wins; a late write of an earlier read does not replace', () => {
  db.prepare("INSERT INTO film VALUES('film:6')").run();
  record({ film: 'film:6', kind: 'rating', value: 6, observedAt: T, source: 'diary', ingestedAt: 100, observationId: 'd1' });
  record({ film: 'film:6', kind: 'rating', value: 8, observedAt: T, source: 'diary', ingestedAt: 200, observationId: 'd0' });
  assert.equal(fact('film:6', 'rating').value, 8);
  record({ film: 'film:6', kind: 'rating', value: 2, observedAt: T, source: 'diary', ingestedAt: 150, observationId: 'd9' });
  assert.equal(fact('film:6', 'rating').value, 8); // late write of an earlier read does not replace
});
check('S08 repeated same-day viewings stay distinct; rows without an id collapse to one day entry', () => {
  const ins = db.prepare('INSERT OR IGNORE INTO personal_viewing(film_id,viewing_key,watched_date,rating_at_entry,rewatch,viewings_certain) VALUES(?,?,?,?,?,?)');
  ins.run('film:1', 'viewing:11', '2026-11-01', 8, 0, 1); ins.run('film:1', 'viewing:12', '2026-11-01', 8, 1, 1);
  ins.run('film:1', 'day:2026-11-02', '2026-11-02', null, null, 0); ins.run('film:1', 'day:2026-11-02', '2026-11-02', null, null, 0);
  assert.equal(db.prepare('SELECT count(*) c FROM personal_viewing WHERE film_id=?').get('film:1').c, 3);
});
check('S09 stale marker generation refuses the whole batch (no fact, no history)', () => {
  db.prepare("INSERT INTO film VALUES('film:7')").run();
  assert.equal(record({ film: 'film:7', kind: 'rating', value: 8, observedAt: T, source: 'owner', observationId: 'x' }, 6).startsWith('refused'), true);
  assert.equal(fact('film:7', 'rating'), undefined); assert.equal(hist('film:7', 'rating').length, 0);
});
check('S10 atomic terminal disposition: fact + candidate state + operation history in one batch; stale operation history rejects all of it', () => {
  db.prepare("INSERT INTO film VALUES('film:8')").run();
  db.prepare("INSERT INTO personal_rated_candidate VALUES('sha1','lidX','admitting',1)").run();
  db.prepare("INSERT INTO personal_operation_history VALUES('admission:lid:lidX',2)").run();
  const settle = (expectedApplied) => batch(() => {
    guardMarker(7);
    db.prepare(`UPDATE personal_guard SET ok=CASE WHEN (SELECT applied FROM personal_operation_history WHERE op_key='admission:lid:lidX')=:e THEN 1 ELSE 0 END WHERE id=1`).run({ e: expectedApplied });
    db.prepare(`UPDATE personal_rated_candidate SET state='verified', row_version=row_version+1 WHERE archive_sha='sha1' AND lid='lidX' AND row_version=1`).run();
    db.prepare(`UPDATE personal_guard SET ok=CASE WHEN changes()=1 THEN 1 ELSE 0 END WHERE id=1`).run();
    recordStatements({ film: 'film:8', kind: 'rating', value: 9, observedAt: T, source: 'export', observationId: 'imp1' });
    db.prepare(`UPDATE personal_operation_history SET applied=applied+1 WHERE op_key='admission:lid:lidX'`).run();
  });
  assert.equal(settle(1).startsWith('refused'), true); // a concurrent writer moved the history to 2
  assert.equal(fact('film:8', 'rating'), undefined);
  assert.equal(db.prepare("SELECT state FROM personal_rated_candidate WHERE lid='lidX'").get().state, 'admitting');
  assert.equal(settle(2), 'committed');
  assert.equal(fact('film:8', 'rating').value, 9);
  assert.equal(settle(3).startsWith('refused'), true); // replay after commit: candidate already verified (row_version moved)
});
const mergeSplit = () => {
  const snap = () => JSON.stringify(['personal_fact', 'personal_fact_history'].map((t) => db.prepare(`SELECT * FROM ${t} WHERE film_id IN ('film:m1','film:m2') ORDER BY 1,2,3,4`).all()));
  for (const f of ['film:m1', 'film:m2']) db.prepare('INSERT OR IGNORE INTO film VALUES(?)').run(f);
  record({ film: 'film:m1', kind: 'rating', value: 6, observedAt: T, source: 'film_page', observationId: 'm1-r' });
  record({ film: 'film:m2', kind: 'rating', value: 8, observedAt: T + 10, source: 'film_page', observationId: 'm2-r' });
  record({ film: 'film:m2', kind: 'watched', value: 1, observedAt: T + 10, source: 'diary', observationId: 'm2-w' });
  const before = snap();
  db.exec('BEGIN');
  const rid = Number(db.prepare("INSERT INTO personal_reassignment(from_film,to_film) VALUES('film:m1','film:m2')").run().lastInsertRowid);
  // competing holder for 'rating': newer observation stays current, the other row is preserved in personal_fact_displaced
  db.prepare("INSERT INTO personal_fact_displaced SELECT ?,film_id,kind,value,observed_at,source,source_rank,ingested_at,observation_id,effective_on,rev FROM personal_fact WHERE film_id='film:m1' AND kind='rating'").run(rid);
  db.prepare("DELETE FROM personal_fact WHERE film_id='film:m1' AND kind='rating'").run();
  for (const h of db.prepare("SELECT id FROM personal_fact_history WHERE film_id='film:m1'").all()) {
    db.prepare("UPDATE personal_fact_history SET film_id='film:m2' WHERE id=?").run(h.id);
    db.prepare("INSERT INTO personal_reassignment_item VALUES(?,?,?,?)").run(rid, 'personal_fact_history', String(h.id), '');
  }
  db.exec('COMMIT');
  const mergedOk = db.prepare("SELECT count(*) c FROM personal_fact WHERE film_id='film:m1'").get().c === 0 && db.prepare("SELECT value FROM personal_fact WHERE film_id='film:m2' AND kind='rating'").get().value === 8;
  db.exec('BEGIN'); // split = inverse of the ledger entry
  db.prepare("INSERT INTO personal_fact SELECT film_id,kind,value,observed_at,source,source_rank,ingested_at,observation_id,effective_on,rev FROM personal_fact_displaced WHERE reassignment_id=?").run(rid);
  for (const it of db.prepare("SELECT k1 FROM personal_reassignment_item WHERE reassignment_id=? AND tbl='personal_fact_history'").all(rid)) db.prepare("UPDATE personal_fact_history SET film_id='film:m1' WHERE id=?").run(Number(it.k1));
  db.prepare('DELETE FROM personal_fact_displaced WHERE reassignment_id=?').run(rid);
  db.exec('COMMIT');
  return { mergedOk, restored: snap() === before };
};
check('S11 reversible merge/split with competing holders: nothing lost, split restores both Films exactly', () => {
  const r = mergeSplit(); assert.equal(r.mergedOk, true); assert.equal(r.restored, true);
});
check('S12 incomplete or inconsistent baseline manifest fails closed; accounting identity holds', () => {
  const plan = (m) => { const s = m.attributed + m.duplicate + m.pending + m.conflict + m.excluded; if (s !== m.input) throw new Error('accounting_mismatch'); if (!m.complete) throw new Error('manifest_incomplete'); return 'ok'; };
  assert.equal(plan({ input: 10, attributed: 6, duplicate: 1, pending: 2, conflict: 1, excluded: 0, complete: true }), 'ok');
  assert.throws(() => plan({ input: 10, attributed: 6, duplicate: 1, pending: 2, conflict: 0, excluded: 0, complete: true }), /accounting_mismatch/);
  assert.throws(() => plan({ input: 10, attributed: 10, duplicate: 0, pending: 0, conflict: 0, excluded: 0, complete: false }), /manifest_incomplete/);
});
check('S13 unattributed source observation stays out of facts until attributed (never read by film.id readers)', () => {
  db.prepare("INSERT INTO personal_source_observation VALUES('letterboxd:zzz','rating','so1',8,?, 'diary','pending',NULL)").run(T);
  assert.equal(db.prepare("SELECT count(*) c FROM personal_fact WHERE film_id='letterboxd:zzz'").get().c, 0);
  assert.equal(readPersonal('letterboxd:zzz').watched, 'unknown');
});

// Query plans over a synthetic population: 50k Films x 2 kinds, 50k viewings.
db.exec('BEGIN');
const insF = db.prepare("INSERT OR IGNORE INTO film VALUES(?)");
const insP = db.prepare("INSERT OR IGNORE INTO personal_fact(film_id,kind,value,observed_at,source,source_rank,observation_id) VALUES(?,?,?,?,?,?,?)");
const insV = db.prepare("INSERT OR IGNORE INTO personal_viewing VALUES(?,?,?,?,?,?)");
for (let i = 0; i < 50_000; i++) {
  const id = 'film:s' + String(i).padStart(6, '0'); insF.run(id);
  insP.run(id, 'watched', 1, T, 'diary', 1, 'w' + i); insP.run(id, 'rating', i % 7 === 0 ? null : 1 + (i % 10), T, 'diary', 1, 'r' + i);
  insV.run(id, 'viewing:' + i, '2026-01-01', null, 0, 1);
}
db.exec('COMMIT');
const plan = (label, sql, ...args) => { const rows = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map((r) => r.detail); return { label, rows, fullScan: rows.some((d) => /^SCAN personal_/.test(d)) }; };
const plans = [
  plan('point read, both fact kinds, one Film', "SELECT kind,value,observed_at FROM personal_fact WHERE film_id='film:s000100'"),
  plan('batch read, 50 Films', `SELECT film_id,kind,value FROM personal_fact WHERE film_id IN (${Array.from({ length: 50 }, (_, i) => `'film:s${String(i).padStart(6, '0')}'`).join(',')})`),
  plan('keyset page over facts', "SELECT film_id,kind,value FROM personal_fact WHERE film_id > 'film:s010000' ORDER BY film_id,kind LIMIT 200"),
  plan('viewings of one Film, newest first', "SELECT viewing_key,watched_date FROM personal_viewing WHERE film_id='film:s000100' ORDER BY watched_date DESC"),
  plan('history of one fact', "SELECT change,value FROM personal_fact_history WHERE film_id='film:s000100' AND kind='rating' ORDER BY id"),
  plan('consumed anti-join for a 200-Film candidate set (footer / Finds)', `SELECT c.id FROM (SELECT id FROM film WHERE id > 'film:s020000' ORDER BY id LIMIT 200) c WHERE NOT EXISTS (SELECT 1 FROM personal_fact p WHERE p.film_id=c.id AND ((p.kind='watched' AND p.value=1) OR (p.kind='rating' AND p.value IS NOT NULL)))`),
];
console.log('=== scenarios ===');
for (const [s, n] of results) console.log(s, n);
console.log('=== query plans (50k Films, 100k facts, 50k viewings, synthetic) ===');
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
