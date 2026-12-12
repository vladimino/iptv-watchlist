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
| Operator package | `scripts/film-search-r2-harness.mjs`: `classes` / `plan` / `prove` CLI; export closure; read-only traversal DB; budget holdpoints; catalog-fact oracle; query derivation with witnesses; drop guards |
| W2 adapter reuse | Production exports via `createW2Adapter({readOnly:true})` (`exportRead` + `assertReadOnly` before send); shadow load via writable W2 instance; **`d1-migration-window-production.mjs` neither used nor relaxed** |
| `node scripts/film-search-r2-harness.mjs classes\|plan\|prove` | `notAGo: true`; offline mocked lifecycle proves write refusal, identity, drop-production refusal |
| `node tests/film-search-r2-harness.mjs` | `ok film-search-r2-harness` — all **eight** classes, interior grams, genuine short tokens, ≥1 empty continuation, fail-closed caps/meta/work, hard digest pin |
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
| Caps / holdpoints | `R2_CAPS` enforced **before** the next request: pages/query 5,000; pages total 50,000; provider rows_read total 50,000,000; wall 1,800,000 ms; export rows_read 2,000,000 / 120,000 ms. Cursor repetition, non-exhaustion, unexpected `unavailable`/`indexLag` for required classes, ordered-parity failure → stop |
| Typed unavailable | Domain sorts/filters still `unavailable` are **not** approximated; one refused-capability smoke page is enough; required classes must not silently skip |
| Dataset consistency | Frozen shadow + `CONSISTENCY_SQL` before traversal: `film` count = `film_search_sort` count; zero sort orphans; zero redirect `from_id` still present as `film` rows; schema pin match. Live keyset remains the product semantic; R2 proves ordered parity on one immobilized dataset |
| Export scope (production reads) | Exact tables in `EXPORT_TABLES`: `schema_contract`, `film_person_authority`, `film`, `film_alias`, `film_redirect`, `film_external_id`, `film_metadata`, `watchlist_film`, `film_dimension`, `film_localization_source`, `owner_review_entry` (film), `film_search_term`, `film_search_sort`. Keyset pages of `exportPageRows=1000`. One request per statement, no retries, `rows_written=0` required |
| Cleanup | `dropShadowGuard` before drop: described uuid+name must match GO-recorded shadow; **never** drop production uuid; ambiguous create/drop → stop and reconcile. Describe-verified gone on all exits unless owner retains |
| Explicitly out | Second reader; route/UI; changing `W`/`setMax` in the same GO; mandatory optimizer from R1 dense DISTINCT counts alone; treating candidate-count agreement as ordered parity; production writes; production migration operator |

## Lifecycle (executable entry)

Offline: `node scripts/film-search-r2-harness.mjs plan` emits the frozen operation (still `notAGo: true`). Under a future GO the operator process follows:

1. Describe + `verifyIdentity` production  
2. `exportAll` through read-only W2 adapter (holdpoints on export caps)  
3. Create shadow; describe must show a **fresh** id+name (`iptv-s5b-r2-shadow`); pre-existing name stops  
4. Apply migration chain to schema pin; readback  
5. Load exports (batch limits from `R2_CAPS`); per-table count readback  
6. `consistencyChecks` / `CONSISTENCY_SQL`  
7. Build catalog via `catalogFromRows` (canonical titles/aliases/filters from loaded facts + real `displayTitles` on shadow)  
8. `deriveClassQueries` with witnesses  
9. `runClass` × 8 under shared budget; provider accounting includes collaborator reads  
10. Sanitized evidence; `dropShadowGuard` + drop + describe-gone  

`prove` CLI exercises the mocked subset (identity, export read-only refusal, traversal write refusal, production drop refusal) without network credentials.

## Representative classes (pinned)

| id | Intent | Derivation witness |
| --- | --- | --- |
| exact_name | Tier-1 exact | Unique exact normalized name |
| prefix_name | Tier-2 prefix | Proper prefix with tier 2, not an exact name |
| substring_rare | Selective gram/substring | Interior trigram, DISTINCT Films = 1 |
| substring_dense | Dense gram/substring | Interior trigram, highest DISTINCT Films among interior grams |
| short_tokens | Token driver | Two tokens each < 3 chars; query is not an exact name |
| browse | Full alphabetical browse | No `q` |
| alphabetical_text | Alpha + text | Reuses a selective text `q` |
| watchlist_filter | Selective available filter | `watchlist=true` browse |

## Expected effort / cost (proposal, not a measurement)

Shadow create + chain to v73 + full-catalog export/load dominate. Traversal: 8 classes under `workBound=200` (dense classes may need many empty/partial pages). Wall and provider meta are recorded; R1's 2.1M rows_read / 619 ms was **diagnostic statement cost**, not per-request search latency. Stop rather than invent a product gate if caps bind.

## Sanitized evidence shape

Dated evidence file under `docs/evidence/architecture/`: per-class page counts, empty continuations, reader work totals (driver vs probe/hydration) **and** provider rows_read/duration totals, ordered-parity ok, schema/identity pins, shadow lifecycle, export totals with `rows_written=0`, consistency counts, query witnesses (density/tier only — no titles). No titles, raw catalog query strings, or film ids in the published file.

## What this GO does not decide

Changing `FILM_SEARCH_WORK_BOUND` / `FILM_SEARCH_SET_MAX`, activating routes/UI, enabling domain sorts/filters, or production optimization. Those need separate reviewed changes citing R2 (and R1) evidence.

## Rollback

Harness code/docs rollback changes no D1/R2 data. An executed R2 under a future GO drops its throwaway shadow; production was read-only. Code rollback never reverts markers, Access or schedules.
