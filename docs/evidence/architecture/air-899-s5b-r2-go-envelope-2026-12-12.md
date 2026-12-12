# AIR-899 S5b-R R2: dark-reader traversal harness GO envelope (prepared, awaiting scoped owner GO)

Date: 2026-12-12 (offline preparation only — no production or shadow D1 statement, shadow create/load/drop,
route activation or Access change was performed or is authorized by this document). Card:
[AIR-899](https://trello.com/c/dBmAI1Jw). Procedure: [R2 outline](../../runbooks/film-search-measurement.md#phase-r2-outline-end-to-end-traversal-against-d1-harness-decided-with-the-r1-evidence).
R1 evidence: [air-899-s5b-r1-measurement-2026-12-12.md](air-899-s5b-r1-measurement-2026-12-12.md)
(merged via PR #1469, squash `7a394213`). Kit pin: `scripts/film-search-r2-harness.mjs` /
`tests/film-search-r2-harness.mjs` on `main` after this PR; dark reader
`src/film-search-reader.js` **unchanged**.

## Binding choice (production read-only vs shadow)

| Option | Same-dataset ordered parity | Risk / cost | Verdict |
| --- | --- | --- | --- |
| **A. Production read-only binding** | Reader uses **live keyset** semantics (not a snapshot). Index maintenance is live after AIR-877. An oracle export taken before/during/after a multi-page exhaustion walk cannot be proven to be the same frozen name/sort/filter set the reader walked. Ordered parity would degrade to a live-keyset observation, not the acceptance proof. | Lowest infra cost (no shadow). Concurrent writes can change pages mid-walk; empty-continuation accounting still valid as live behaviour, but exact oracle equality is not. | **Not recommended** for the R2 ordered-parity acceptance criterion |
| **B. Throwaway shadow loaded from production read-only exports** | Export catalog + search index (+ the small collaborator facts the reader probes) with `rows_written=0`; load into a new shadow; **no Worker writers** bind to the shadow. Reader and oracle both run against that frozen image → one dataset, exact ordered deduplicated parity is provable. | Higher one-shot cost (create/schema/load/drop). Production stays read-only. Shadow name must be fresh; never reuse. | **Recommended** |

**Recommendation: B (shadow).** Prefer production read-only only if a future design proves reader↔oracle consistency on one dataset without a freeze; R1+live maintenance do not provide that proof today. Work/latency numbers from the shadow are still real D1 provider meta for that image; they are not extrapolated into a product latency gate. Keep provisional `W=200` / `setMax=500` until traversal evidence justifies a separate reviewed change (R1 dense DISTINCT Films of 2,204 / 2,137 are lower bounds on raw postings and already rule out a complete set from those dense sources at `setMax=500`; they do not alone mandate an optimizer change).

## Offline preparation readback (this PR)

| Check | Result |
| --- | --- |
| Dark reader | `searchFilms` / `filmSearchResponse` reused; no second reader / no route registration |
| Harness | `scripts/film-search-r2-harness.mjs`: 8 pinned query classes, digest via `classesDigest()`, drain-to-exhaustion, page work accounting (driver vs probe/hydration/selectivity), ordered-parity helper |
| `node scripts/film-search-r2-harness.mjs classes` | `notAGo: true`, 8 classes |
| `node tests/film-search-r2-harness.mjs` | `ok film-search-r2-harness` — fixture drain equals oracle for exact / dense substring / short tokens / browse / alphabetical-text / watchlist; typed `unavailable` still refused |
| Classes digest | `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b` (`classesDigest()` over the frozen registry; any class change is a new GO text) |

## Exact GO parameters proposed

| Parameter | Proposed exact value |
| --- | --- |
| Card / phase | AIR-899 R2 only. Does **not** authorize R1 replay, route/UI activation, flags, Tasks, Access, schema apply on production, product caps from measured numbers |
| Actor | Authorized Controller/operator named in the owner GO; sole executor |
| Production target (reads only) | D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. Describe identity before first export; mismatch stops |
| Shadow target (all harness writes/loads) | New throwaway D1 named `iptv-s5b-r2-shadow` (if that name exists, stop — never reuse; a fresh GO may name a dated successor). Record returned `database_id`+name. Every load write only after identity re-verify of that id+name |
| Schema pin | Live production `schema_contract.version` (R1: **73**). Shadow gets migration-chain prefix `migrations/*.sql` up to that version, file-by-file; readback must equal the pin. Unexpected production version → Controller disposition |
| Reader binding | `env.DB` = shadow handle through a **read-only** adapter surface for the traversal itself (writes only during the authorized load phase). Collaborators: real `ReadModel.displayTitles` (or the same injected contract as production), Film/Person authority + identity reads against the **shadow** facts loaded for those paths (or typed stand-ins only when a fact family was intentionally not exported — then that class is skipped / marked unavailable, never approximated) |
| Defaults | `workBound=200`, `setMax=500` (provisional). Measure; do not change in this GO |
| Query-class registry | The eight ids in `QUERY_CLASSES` / `classesDigest()` from `scripts/film-search-r2-harness.mjs`. Concrete `q` values for text classes are **derived on the shadow** after load (selective exact/prefix; rare vs dense gram/token using the R1 SQL-side hottest/rarest pattern) so titles never enter evidence. Watchlist filter uses `watchlist=true` only |
| Traversal | Per class: `drainSearch` to exhaustion, page limit `pagesPerQuery=5000` (GO may lower). Record empty continuations (`items=[]` with `next`). Concatenate non-identity `filmId`s in order; compare to brute-force oracle over the **same frozen shadow name/sort/filter sets** (`tests/film-search-reader.mjs` oracle pattern) |
| Accounting | Per page from reader `work`: statements, roundTrips, rowsRead, **driverRows**, **probeStatements**, **hydrationStatements**, selectivityStatements, plan, latencyMs; plus provider `meta` per underlying statement when the adapter records it. Driver vs probe/hydration kept separate (ADR 0243 decision 4) |
| Caps / stop guards | Harness `R2_CAPS` unless GO lowers: pages/query 5,000; pages total 50,000; reported rowsRead total 50,000,000; wall 1,800,000 ms. Also stop on: identity mismatch; schema unexpected; export `rows_written≠0`; load failure; digest/class mismatch; page http ≠ 200; ordered-parity failure; page_cap; missing `work` fields. Near-cap observations may be recorded without inventing a new informal threshold |
| Typed unavailable | Sorts/filters still `unavailable` (`predicted_rating`, `own_rating`, `year` sort, `availability`, `available`, `rated`, `watched`, `has_prediction`) are **not** approximated; one refused-capability smoke page is enough |
| Dataset consistency method | **Frozen shadow image**, not a production snapshot cursor claim. Live keyset remains the product semantic of the reader; R2 proves ordered parity on one immobilized dataset that both oracle and reader read. Concurrent production writers do not touch the shadow |
| Export scope (production reads) | Read-only, one statement per request, no retries, `rows_written=0` required: `film`, `film_alias` (if needed for oracle names), `film_search_term`, `film_search_sort`, `watchlist_film`, `film_metadata` (year/runtime/genres for available filters), authority/identity facts required by the real collaborators for the chosen hydrate path, `schema_contract`. Cumulative export caps: same spirit as W2 exports (2M rows_read / 120s unless GO lowers). Identifiers stay operator-local; published evidence is counts/plans/work only |
| Cleanup | Shadow dropped after evidence capture, describe-verified gone, on all exits including stops unless owner asks to retain |
| Explicitly out | Second reader; route/UI; changing `W`/`setMax` in the same GO; mandatory optimizer from R1 dense DISTINCT counts alone; treating candidate-count agreement as ordered parity; production writes |

## Representative classes (pinned)

| id | Intent | Notes from R1 |
| --- | --- | --- |
| exact_name | Tier-1 exact | Drivers indexed (PK) |
| prefix_name | Tier-2 prefix | Drivers indexed |
| substring_rare | Selective gram/substring | Rarest gram DISTINCT Films = 1 at R1 |
| substring_dense | Dense gram/substring | Hottest gram DISTINCT Films = 2,204 (lower bound on raw postings; set plan out of reach at setMax 500) |
| short_tokens | Token driver | Hottest token prefix DISTINCT = 2,137 at R1 |
| browse | Full alphabetical browse | Covering sort index |
| alphabetical_text | Alpha + text | Mixed |
| watchlist_filter | Selective available filter | 381 watchlist browse Films at R1 |

## Expected effort / cost (proposal, not a measurement)

Shadow create + chain to v73 + export/load of ~15k Films / ~240k term rows is the dominant cost (one-shot). Traversal: 8 classes × up to thousands of pages in the worst dense walk under `workBound=200` (dense classes may need many empty/partial pages). Wall and provider meta are recorded; R1's 2.1M rows_read / 619 ms was **diagnostic statement cost**, not per-request search latency — do not extrapolate it. Stop rather than invent a product gate if caps bind.

## Sanitized evidence shape

Dated evidence file under `docs/evidence/architecture/`: per-class page counts, empty continuations, work totals (driver vs probe/hydration), ordered-parity ok/fail, schema/identity pins, shadow lifecycle (created id, dropped), export totals with `rows_written=0`, limitations (what was not loaded; any typed skip). No titles, raw query strings that are catalog titles, or film ids in the published file (class id + density + counts only; derived terms stay off-evidence).

## What this GO does not decide

Changing `FILM_SEARCH_WORK_BOUND` / `FILM_SEARCH_SET_MAX`, activating routes/UI, enabling domain sorts/filters, or production optimization. Those need separate reviewed changes citing R2 (and R1) evidence.

## Rollback

Harness code/docs rollback changes no D1/R2 data. An executed R2 under a future GO drops its throwaway shadow; production was read-only. Code rollback never reverts markers, Access or schedules.
