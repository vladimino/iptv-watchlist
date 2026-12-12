# AIR-899 S5b-R R2: dark-reader traversal harness GO envelope (prepared, awaiting scoped owner GO)

Date: 2026-12-12 (offline preparation only — no production or shadow D1 statement, shadow create/load/drop,
route activation or Access change was performed or is authorized by this document). Card:
[AIR-899](https://trello.com/c/dBmAI1Jw). Procedure: [R2 outline](../../runbooks/film-search-measurement.md#phase-r2-outline-end-to-end-traversal-against-d1-harness-decided-with-the-r1-evidence).
R1 evidence: [air-899-s5b-r1-measurement-2026-12-12.md](air-899-s5b-r1-measurement-2026-12-12.md)
(merged via PR #1469, squash `7a394213`). Kit pin: `scripts/film-search-r2-harness.mjs` /
`tests/film-search-r2-harness.mjs` on `main` after this PR; reuses reviewed
`scripts/film-search-w2-adapter.mjs`; dark reader `src/film-search-reader.js` **unchanged**.

## Binding choice (production read-only vs shadow)

| Option | Same-dataset ordered parity | Risk / cost | Verdict |
| --- | --- | --- | --- |
| **A. Production read-only binding** | Reader uses **live keyset** semantics (not a snapshot). Index maintenance is live after AIR-877. An oracle export taken before/during/after a multi-page exhaustion walk cannot be proven to be the same frozen name/sort/filter set the reader walked. Ordered parity would degrade to a live-keyset observation, not the acceptance proof. | Lowest infra cost (no shadow). Concurrent writes can change pages mid-walk; empty-continuation accounting still valid as live behaviour, but exact oracle equality is not. | **Not recommended** for the R2 ordered-parity acceptance criterion |
| **B. Throwaway shadow loaded from production read-only exports** | Export the pinned closure below with `rows_written=0`; load into a new shadow; **no Worker writers** bind to the shadow. Reader, real collaborators and catalog-fact oracle all run against that frozen image → one dataset, exact ordered deduplicated parity is provable. Consistency SQL must pass before traversal (sort coverage, zero orphans, redirect integrity). | Higher one-shot cost (create/schema/load/drop). Production stays read-only. Shadow name must be fresh; never reuse. | **Recommended** |

**Recommendation: B (shadow).** Prefer production read-only only if a future design proves reader↔oracle consistency on one dataset without a freeze; R1+live maintenance do not provide that proof today. Keep provisional `W=200` / `setMax=500` until traversal evidence justifies a separate reviewed change.

## Offline preparation readback (this PR)

| Check | Result |
| --- | --- |
| Dark reader | `searchFilms` / `filmSearchResponse` reused; no second reader / no route registration |
| Operator package | `scripts/film-search-r2-harness.mjs`: `classes` / `plan` / `run` / `prove` CLI; **one** adapter-injected orchestrator `runShadowLifecycle` (keeps sanitized per-class parity/work/provider deltas + export/load budget); export closure (PK keysets, AND-continuation, `owner_review_authority`); `loadExports` re-verifies expected shadow uuid/name per EXPORT_TABLE (GO-bound uuid for the run; not every insert batch); keyset-paged post-load catalog/index reads; index-image consistency; read-only traversal DB with **sticky STOP**; shared budget + **terminal** `assertWithinCaps`; schema pin **73** + per-table load counts; catalog-fact oracle; code-point gram/token witnesses (`distinctFilmPostings` = DISTINCT Films); drop guards. Fresh shadow create/migration/drop uses the existing W2 manual procedure under the exact GO |
| W2 adapter reuse | Production exports via `createW2Adapter({readOnly:true, timeoutMs:120000})` (`exportRead` + `assertReadOnly` before send); shadow load via writable W2 instance with `maxBatchStatements`/`maxBatchBytes` pinned to `R2_CAPS` load caps; traversal via `traversalDbFromW2Adapter` → `createReadOnlyTraversalDb` (holdpoint+send+record inside one serial section); **`d1-migration-window-production.mjs` neither used nor relaxed** |
| `node scripts/film-search-r2-harness.mjs classes\|plan\|run\|prove` | `notAGo: true`; `run` emits exact W2 operator steps; `prove` runs sticky-STOP Promise.all one-send proof + offline **v73 sqlite lifecycle** through `runShadowLifecycle` (export multipage → load → real `displayTitles` → 8 classes → drop guard) |
| `node tests/film-search-r2-harness.mjs` | `ok film-search-r2-harness` — sticky STOP latch, `run` CLI, lifecycle + all **eight** classes (tiny + representative defaults), interior code-point grams, short-token/token driver, ≥1 empty continuation, shared-budget terminal caps, hard digest pin |
| Classes digest | **`f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b`** (`CLASSES_DIGEST` hard pin ≡ `classesDigest()`) |

## Exact GO parameters proposed

| Parameter | Proposed exact value |
| --- | --- |
| Card / phase | AIR-899 R2 only. Does **not** authorize R1 replay, route/UI activation, flags, Tasks, Access, schema apply on production, product caps from measured numbers |
| Actor | Authorized Controller/operator named in the owner GO; sole executor |
| Production target (reads only) | D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `verifyIdentity` before first export; mismatch stops |
| Shadow target | New throwaway D1 named `iptv-s5b-r2-shadow` (if that name exists, stop — never reuse). Record returned `database_id`+name. Every load write only after identity re-verify of that id+name |
| Schema pin | Live production `schema_contract.version` (R1: **73**). Shadow gets migration-chain prefix `migrations/*.sql` up to that version, file-by-file; readback must equal the pin |
| Adapter | `createW2Adapter` from `scripts/film-search-w2-adapter.mjs`. Production: `readOnly:true` (prepare itself throws; exports only through `exportRead`). Shadow: writable for schema/load only. Traversal: `createReadOnlyTraversalDb` / `traversalDbFromW2Adapter` — `assertReadOnly` before every statement, `run()` refused, provider meta required |
| Collaborators | Real `displayTitles` (canonical ReadModel) against the **shadow**; authority + identity reads against shadow facts from the export closure. No handwaved stand-ins for required classes |
| Defaults | `workBound=200`, `setMax=500` (provisional). Measure; do not change in this GO |
| Query-class registry | Eight ids in `QUERY_CLASSES`; digest hard-pinned. Concrete `q` from `deriveClassQueries(catalog)` on the shadow after load with tier/interior/short-token witnesses. Watchlist uses `watchlist=true` only |
| Traversal | Per class: `runClass` → `drainSearch` to exhaustion under shared budget. Empty continuations counted. Concatenate non-identity `filmId`s; compare to catalog-fact oracle (`oracleRelevance` / `oracleAlpha` over `catalogFromRows`, not the search index alone). Unique IDs + exact order + cursor exhaustion required |
| Accounting | **Separate** reader logical `work.*` (including `work.rowsRead` = returned result rows inside the reader) from **provider** `meta.rows_read` / `duration` / `rows_written` on every export, load, collaborator and traversal statement. Missing/non-numeric meta or missing required `work` fields fail closed (never defaulted to 0). Provider `rows_written` must be 0 on reads |
| Caps / holdpoints | `R2_CAPS` enforced **before** the next request **and** by terminal `assertWithinCaps` after every accepted response (catches last-response overruns): pages/query 5,000; pages total 50,000; shared provider rows_read 50,000,000 (export included); wall 1,800,000 ms; export rows_read 2,000,000 / 120,000 ms; load batch ≤200 statements / 512 KiB (exact rendered UTF-8 bytes); load rows_written total 50,000,000. First fatal overruns/bad meta/network refusal **latches** `budget.stop`; queued/follow-up requests refuse before send (even if a collaborator swallows). W2 `timeoutMs=120000`. Cursor repetition, non-exhaustion, missing/non-zero `indexLag`, unexpected `unavailable`, ordered-parity failure → stop |
| Typed unavailable | Domain sorts/filters still `unavailable` are **not** approximated; one refused-capability smoke page is enough; required classes must not silently skip |
| Dataset consistency | Frozen shadow + `CONSISTENCY_SQL` before traversal: `film` count = `film_search_sort` count; zero sort orphans; zero redirect `from_id` still present as `film` rows; schema pin match. Plus `indexImageConsistency`: full rebuilt name/gram/token/sort sets vs loaded index (not counts alone). Coherent capture, not a temporal production snapshot claim. Live keyset remains the product semantic; R2 proves ordered parity on one immobilized dataset |
| Export scope (production reads) | Exact tables in `EXPORT_TABLES`: `schema_contract`, `film_person_authority`, **`owner_review_authority`**, `owner_review_cas`, `film`, `film_alias`, `film_redirect`, `film_external_id` (orderBy PK `film_id, scheme, value`), `film_metadata`, `watchlist_film`, `film_dimension`, `film_localization_source` (orderBy PK `film_id, source`), `owner_review_entry` (film; page 2+ uses **AND**), `film_search_term`, `film_search_sort`. Keyset pages of `exportPageRows=1000`. One request per statement, no retries, `rows_written=0` required |
| Cleanup | `dropShadowGuard` before drop: described uuid+name must match GO-recorded shadow; **never** drop production uuid; ambiguous create/drop → stop and reconcile. Describe-verified gone on all exits unless owner retains |
| Explicitly out | Second reader; route/UI; changing `W`/`setMax` in the same GO; mandatory optimizer from R1 dense DISTINCT counts alone; treating candidate-count agreement as ordered parity; production writes; production migration operator |

## Lifecycle (executable entry)

Offline: `node scripts/film-search-r2-harness.mjs plan` emits the frozen operation; `run` emits the exact W2 operator commands (still `notAGo: true`). `prove` runs sticky-STOP + the full offline sqlite v73 rehearsal (`runOfflineLifecycle` → `runShadowLifecycle`). Under a future GO the operator builds W2 adapters and calls **`runShadowLifecycle` once** (same function the offline proof uses):

1. Describe + `verifyIdentity` production  
2. `exportAll` through read-only W2 adapter (shared + export holdpoints; terminal caps)  
3. Create shadow; describe must show a **fresh** id+name (`iptv-s5b-r2-shadow`); pre-existing name stops  
4. Apply migration chain to schema pin **73**; identity re-check before each write batch; readback (`schema_contract` verify-only on load)  
5. `loadExports({expectedShadow})`: re-`assertShadowWritable` before every table; singleton verify/update; `film_person_authority` via **legal transition path** (baseline → prepared → d1) with metered readback; inserts under exact rendered load batch caps with actual write meta  
6. Every post-load SELECT (consistency, catalog, collaborators) through metered `createReadOnlyTraversalDb`; `consistencyChecks` / `CONSISTENCY_SQL` + per-table loaded↔exported counts + `indexImageConsistency`  
7. Build catalog via `catalogFromRows` + real canonical `displayTitles` on shadow (exported non-default `owner_review_authority` required)  
8. `deriveClassQueries` with code-point gram / token-driver / tier witnesses and measured densities (`distinctFilmPostings` = DISTINCT Films carrying the gram)  
9. `runClass` × 8 under **shared** budget (defaults; tiny path used offline to force empty continuations); sticky STOP latch; collaborator reads serialized through the same adapter accounting  
10. Sanitized evidence; `dropShadowGuard` + drop + describe-gone 

## Representative classes (pinned)

| id | Intent | Derivation witness |
| --- | --- | --- |
| exact_name | Tier-1 exact | Unique exact normalized name |
| prefix_name | Tier-2 prefix | Proper prefix with tier 2, not an exact name |
| substring_rare | Selective gram/substring | Interior **code-point** trigram (no spaces); sole best-tier-3; recorded postings + bestDistinct |
| substring_dense | Dense gram/substring | Interior code-point trigram with highest best-tier-3 / postings among eligible grams |
| short_tokens | Token driver | Two tokens each < 3 chars; best tier 3; driver=`token`; not an exact name |
| browse | Full alphabetical browse | No `q` |
| alphabetical_text | Alpha + text | Reuses a selective text `q` |
| watchlist_filter | Selective available filter | `watchlist=true` browse |

## Expected effort / cost (proposal, not a measurement)

Shadow create + chain to v73 + full-catalog export/load dominate. Traversal: 8 classes under `workBound=200` (dense classes may need many empty/partial pages). Wall and provider meta are recorded; R1's 2.1M rows_read / 619 ms was **diagnostic statement cost**, not per-request search latency. Stop rather than invent a product gate if caps bind.

## Sanitized evidence shape

Dated evidence file under `docs/evidence/architecture/`: taken from `runShadowLifecycle` result — per-class page counts, empty continuations, ordered-parity ok/counts, reader work totals and per-page plan/driver/probe/hydration/latency, per-class provider rows_read/duration/request deltas (collaborators included), phase export/load/catalog/traversal counters, export rows_read/duration and load rows_written, schema/identity pins, shadow lifecycle, consistency counts, query witnesses (density/tier/driver only). No titles, raw catalog query strings, or film ids in the published file.

## What this GO does not decide

Changing `FILM_SEARCH_WORK_BOUND` / `FILM_SEARCH_SET_MAX`, activating routes/UI, enabling domain sorts/filters, or production optimization. Those need separate reviewed changes citing R2 (and R1) evidence.

## Rollback

Harness code/docs rollback changes no D1/R2 data. An executed R2 under a future GO drops its throwaway shadow; production was read-only. Code rollback never reverts markers, Access or schedules.
