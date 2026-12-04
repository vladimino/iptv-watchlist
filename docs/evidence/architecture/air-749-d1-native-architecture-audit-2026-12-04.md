# AIR-749: end-to-end D1-native architecture audit (actual behavior)

[AIR-749](https://trello.com/c/CUd1OuQ0) · 4 December 2026 · pinned to `main` at `e91c8b8093a9c722b058cf09649a47fbf0ed5da2`.

This report is **historical evidence for the pinned commit**. It is offline code inspection only. No production system, database, bucket, flag, Task or Access setting was read or changed; `rows_written = 0` is trivially true because no SQL ran. Everything it says about *current* production state is copied from the repository documents and is therefore **not** a live readback.

It proves *actual behavior*. The *target contract* belongs to [AIR-771](https://trello.com/c/JfHNRgxJ) and is still a draft; where this report compares code with the target it says so. A conflict with an Accepted ADR is reported as an ADR/target conflict, never as permission to bypass the ADR.

## 1. Method, coverage and limits

| Item | Statement |
| --- | --- |
| Pinned baseline | `git rev-parse HEAD origin/main` returned the same commit, `e91c8b8`, on 4 Dec 2026. |
| Deployed revision, schema version, authority markers, flags, Task state | **Not read.** Values quoted from [persistence-and-migration.md](../../architecture/persistence-and-migration.md), [migrations/README.md](../../../migrations/README.md) and the dated evidence are documentation, not present state. |
| Reachability | Classified from `build.mjs` and `scripts/bundle-scope.mjs`, not from file headers. Several headers are stale (section 7). |
| Evidence grade | **[V]** verified by the author reading the cited lines. **[S]** reported by a read-only sub-audit and *not* independently reproduced. The independent reviewer should reproduce a sample of **[S]** rows. |
| Excluded or shallow | `src/watchlist-d1.js` query shapes, `catalogFilmPage`/`catalogAvailable` in `src/sources.js`, `MirrorRead` internals, `src/canonical-metadata-sync-producer.js` beyond `requireExisting`, the prediction-queue rebuild against ADR 0154, and the **global search** requirement (no search route was traced). These are unknowns, not clearances. |
| What this does not claim | The absence of other defects. Coverage is by entrypoint and storage family below, with the exclusions above. |

References: [architecture index](../../architecture/README.md), [persistence and migration](../../architecture/persistence-and-migration.md), [Film/Person lifecycle](../../architecture/film-person-lifecycle.md), [prediction pipeline](../../architecture/prediction-pipeline.md), [ADR 0154](../../adr/0154-prediction-eligibility-independent-of-epg.md), [ADR 0216](../../adr/0216-canonical-film-lifecycle-and-unified-read-contract.md), [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md).

## 2. The Predictions programme-metadata case (AIR-748 lead)

**Reachable and confirmed [V].**

1. `prediction_batch_start` preflight calls `loadJSON(env,'programme.json')` (`src/enrichment.js:3043`); about fifteen other Predictions, diagnostics and queue paths do the same (`:777`, `:805`, `:4078`, `:4102`, `:4219`, `:4595`, `src/prediction-diagnostics.js:490`).
2. With the published-EPG authority ready, `loadJSON` does **not** read R2: `src/worker.js:44-56` routes the key to `PublishedEpg.readDocumentAt` → `readDocument` (`src/published-epg.js:223-234`), which selects every `published_epg_document` chunk row, concatenates the text and runs `JSON.parse`. The R2 copy is only a typed-temporary-fault fallback (`src/mirror-read.js`) or the path when the authority is not ready.
3. Candidate model input comes from that decoded copy. `readFilmsById` (`src/enrichment.js:1910`) first builds a Map over **all** `report.films` (`eligibleEnrichmentFilms`, `:810`) and resolves candidates from it; only ids absent from the programme go to `DiscoveryAuthority.readAdmissionsById` (`src/discovery-authority.js:326`), a targeted read of `discovery_admission.payload_json`. `modelMetadata` (`:816`: title, original, year, genres, synopsis, directors, actors, runtime) is built from whichever copy won.
4. Neither source is the canonical `film` / `film_metadata` / `film_person_credit` rows. No canonical-Film read exists in the selection path.
5. When Discovery is not `ready`, `readFilmsById` falls back to the whole `epg/discovered-films.json` with an `Object.values(catalog).find` scan and to `watchlist.json` (`:1917`, `:1925` and the `watchlist.json` branch that follows).

**Consequences.**

- A change to a Film in its canonical source does not reach the model input until the next EPG publication or Discovery admission refresh. The brief's counterexample "a canonical change is reflected without an EPG change" **fails** for this path. [V]
- The reverse counterexample "an EPG update alone does not change model input" also fails for programme members, because their metadata is the EPG document's copy. [V]
- Selection itself is bounded (`batchSelection` reads candidate ids in chunks, `src/enrichment.js:2937-2995`); the avoidable cost is the whole-document decode and Map at preflight, not a per-candidate scan.

**Verdict.** Confirmed gap against the *target* (canonical Film read, ADR 0216 unified read contract intent). Against the *Accepted* contracts it is a **contract question**: `CANONICAL_READER_REGISTRY` (`src/canonical-catalog-reader.js:501`) lists `programme.json`/`watchlist.json` as an intentional `exception` (independent EPG mirrors), and [ADR 0154](../../adr/0154-prediction-eligibility-independent-of-epg.md) decision 5 keeps the stored programme/watchlist as the membership source while a snapshot is unsealed. Neither clause addresses using the programme copy as the source of *model metadata*. Resolving it is a material decision for the Predictions ownership ADR ([AIR-768](https://trello.com/c/rYrPyzwa)) and selection work ([AIR-748](https://trello.com/c/awpxoPlJ)); it is not decided here.

Not proven: how large the production document is, and whether production runs in the ready state described. Both need an owner-authorized L0 read.

## 3. Verified compliant

| Path | Evidence |
| --- | --- |
| Film permalink status `/film/<id>` | `published_epg_member` single-row read, `src/published-epg.js:313` [S] |
| Catalog film identity by tmdb id | `DiscoveryAuthority.readFilmAdmission` then canonical `film_external_id` fallback; indexed, one Film [S] |
| Canonical title overlay for programme/watchlist | `catalogTitlesFromD1`, targeted by id list [S] |
| Canonical metadata by id list | `catalogMetadataFromD1`, chunked, claim conflict → `identityBlocked` [S] |
| `POST /api/started` Film identity | `catalogStartedFilm` through the verified bridge [S] |
| Credits on the canonical film page | `CREDIT_SELECTION_SQL`, indexed `film_person_credit_order` [S] |
| Person writers | `person_mutation`, `person_state`, `film_credits` units: targeted, fenced, receipted; a missing Person is refused, never created by the credit writer [S] |
| Internal FilmAggregateV1 route | One identity snapshot statement with a statement budget; owner-Access guarded (`src/worker.js:2951-2965`) [V route exists] |
| Read handlers | No storage write found in the traced GET handlers; EPG pin reads are SELECT-only [S] |
| R2 mirrors of EPG, titles, people, metadata, sync, started, owner reviews, prediction queue and ratings documents | D1 is read at `open`; R2 is a fault fallback or a frozen image. Not an operational authority in the healthy path [S] |

## 4. Path matrix: confirmed gaps and risks

Verdict key: **CG** confirmed gap, **PR** probable risk, **IC** intentional contract, **OK** compliant, **UNK** unknown. "Cost" gaps change no answer; they are avoidable reads. `[V]` = author verified, `[S]` = sub-audit, not reproduced.

### Film, Discovery, EPG consumers

| # | Path (entrypoint → code) | Source and shape | Reachability | Verdict | Disposition (retain / simplify / migrate / retire) |
| --- | --- | --- | --- | --- | --- |
| F1 | Predictions candidates → `readFilmsById` (section 2) | programme copy + `discovery_admission` payload; whole-document decode [V] | Live, authority ready | CG vs target; contract question vs ADR 0154/0216 | **Migrate** to canonical Film read under the Predictions ADR. Exit: no `loadJSON('programme.json')` in model input; test that a canonical edit changes the next manifest without an EPG change. Cards: AIR-768, AIR-748 |
| F2 | `GET /api/programme` | title from canonical D1; tmdbId, year, genres, credits, poster from the programme document [S] | Live | IC (published snapshot, ADR 0142) + PR (non-title facts not read from canonical) | **Retain** snapshot; note in AIR-771 which fields must come from canonical |
| F3 | Whole `discovery_admission` scan: `readCatalog` `src/discovery-authority.js:2003-2005` [V]; callers `/api/programme` catalog part, `/api/catalog/available`, `POST /api/catalog/watched` (`src/worker.js:822` [V], whole catalog then `.find`), detailed pipeline status [S] | `SELECT … WHERE state='current'` then `JSON.parse` of every payload, cap 20 000 (`discovery_bounded`) [V] | Live where reached | **CG (cost)**; targeted `readFilmAdmission`/`readAdmissionsById` already exist | **Simplify** to targeted reads. Proposed successor S1 |
| F4 | `GET /api/catalog/film/<tmdbId>` body | loads the whole derived view index (three table scans), the programme document and watchlist, then re-reads two keys by id [S] | Live | **CG (cost)** | **Simplify**. Proposed S2 |
| F5 | Derived view index `derivedViewIndex` | three whole-table keyset scans of prediction/ratings tables, hard caps [S] | Live (ADR 0192 derived read model) | CG (cost), IC (design) | **Retain** as read model; stop using it for single-film reads (S2). Cap cliff: UNK counts |
| F6 | `/film/tmdb_<n>` non-member status | two whole-document reads and a scan to map tmdb → owners instead of `film_external_id` [S] | Live on cache miss | **CG (cost + document-copy identity)** | **Migrate** to the indexed external-id claim. Proposed S3 |
| F7 | Watchlist members missing from the stored document | per member about 26 statements, unbounded serial N+1 (acknowledged in `src/canonical-catalog-reader.js`) [S] | Live when `added` is non-empty | CG (cost); correctness compliant | **Simplify**, bounded batch. Proposed S2 |
| F8 | `GET /api/watchlist` | whole current snapshot (≤5000) plus a whole programme document to compare two fields [S] | Live | IC + small CG | **Simplify** the programme read. In S2 |
| F9 | Admin film/people snapshot | whole programme decode and projection of all films/people per request; admin film detail projected from the programme copy [S] | Live, owner-only | PR | **Retain** short term; fold into [AIR-623](https://trello.com/c/ogwMreGD) |
| F10 | Owner-review overlay on every programme/watchlist/catalog read | whole-table read of `owner_review_entry`, row count UNK, write budget caps at 950 [S] | Live | PR | See P3 |
| F11 | Producer snapshot `acquireSealedSnapshot` | whole programme + watchlist documents each slice; Person and credit source is the published projection [S] | Live in the Workflow | **PR**; IC for the Film side | **Migrate** with the Person design (P1) |
| F12 | `metadata_cache` working set | whole-table read for sync steps [S] | Live | PR (cardinality UNK) | **Retain**; measure first |
| F13 | Discovery resolver whole-document path (`src/discovery.js:1493`) | whole catalog read and replace [S] | Conditional on non-D1 archive; reached in production: UNK | UNK | **Retire** after proof of unreachability |
| F14 | `epg-repository`, `generation-stage`, `prediction-repository`, `offline-importer`, `canonical-read-model` | offline or not bundled [S] | Not reachable in the Worker | OK | **Retire or relabel**; S4 |

### Person, Events, Letterboxd and Ratings

| # | Path | Finding | Reachability | Verdict | Disposition |
| --- | --- | --- | --- | --- | --- |
| P1 | Person identity and filter | `/api/d1/persons/.../identity` derives a "human" from slug/name keys with non-indexed expressions: full scans, many queries; owner decisions and role links not stored (reported as limitations) [S] | Live | **CG**, superseded in design by ADR 0236 (not delivered) | **Migrate** with the Person stream (AIR-752–767) |
| P2 | Four parallel role-specific Person authorities: `owner_review_entry.people`, static `REVIEWED_PEOPLE` (868 entries, `src/sources.js`), role-specific `person.role_id` rows, frozen `people.json` [S] | one human can be several rows | Live except frozen R2 | **CG vs target**; ADR 0236 §10 retires them | **Retire** under ADR 0236; no new work item |
| P3 | Owner review write: delete all rows, insert every entry, full R2 mirror PUT; N+1 classify [S] | whole-set replace of a mutable overlay | Live, owner-only | CG | **Migrate**. Proposed S5 (needs design decision) |
| P4 | ADR 0236 canonical Person, normalized credits, enrichment | no table, no code in `src` or `migrations` [S] | Not delivered | IC | Not counted as capability |
| P5 | Stale credit deletion | writers only upsert credits [S] | Live | UNK | Verify |
| P6 | Catalog Enrichment credit read without `LIMIT` [S] | per Film | Conditional on control state (UNK) | PR | Bound it with the Person stream |
| E1 | `GET /api/events` order | listed from R2 `events/items/` in operation-time order; the D1 index is not applied [S] | Live | **CG** (ordering) | Retain until `0057` window, owned by [AIR-770](https://trello.com/c/Ev1PUval) |
| E2 | `event_publication` index, publication writers | on hold, flag off by default [S] | Dormant | IC | Not capability |
| E3 | Non-watchlist event write is a replace, not create-only (`src/worker.js:1143`) [S] | | Live | PR | **Simplify**. In S6 |
| L1–L3 | `ratings_document` whole-document CAS; `links.json` decoded to resolve one alias, N+1 for diary links, a link index beside `film_external_id` [S] | up to 60 000-byte parts, full rewrite per mutation | Live | **CG vs target** (mutable document authority, second identity index) | **Material direction**: Concept Review under AIR-771, not a work item here |
| L6 | Diary `history.json` read-merge-rewrite each run, unbounded growth [S] | | Live | CG (bound UNK) | Same concept review |
| L7 | `ratings_view` full overlay scan, hard ceiling 20 000 rows [S] | | Live | PR (cliff, count UNK) | Same |
| L9 | Rated-candidates document CAS per candidate settle, up to 4 000 000 bytes [S] | | Conditional, owner archive apply | CG | Same |
| L10 | Admission coordinator | targeted by code/lid/id [S] | Live at marker `d1` | OK | Retain |
| S1 | `GET /api/started` | expression-sorted full scan of owner marks [S] | Live | PR (count UNK) | Retain |
| I1–I3 | identity evidence writers (conditional), commit fence 0056 applied per README, import tools dormant [S] | | Conditional / dormant | OK | Retain |

### R2 families that still act as operational authority [S]

`monitor/state.json`; `epg/catalog-poster-weekly.json`; `epg/catalog-poster-negatives.json`; the Discovery fault spool; the Discovery archive CAS pointer; `events/items/` journal and `events/bootstrap.json` (until `0057`); `admin/actions/*/v1/` idempotency records; `enrichment/batch-start/` receipts on the retained deferred-start path. Direct `env.BUCKET` CAS in `src/admin/discovery-recovery.js` for `epg/discovery-resolution.json` is **UNK**: whether the `DiscoveryAuthority.ownsKey` marker gates it was not traced.

Disposition: these are small control or idempotency records, not Film or Person facts. Verdict **retain** with a documented rationale each (a justified bounded control record, not a competing Film authority); the poster negative index and the spool should be checked for cleanup (UNK). This is an observation, not an owner decision.

### Control and dead state [S]

`projection_state`, `projection_run`, `projection_fence` and `projector_window` belong to a projector the persistence document says was removed; the tables remain. Candidates to retire after a code-reference check. The prediction queue is derivable from programme and profile but is a justified persisted control state while the runner depends on it.

Migrations `0057`–`0061` are **not applied** per `migrations/README.md`; their code (`event-publication` index path, `watchlist-discovery-*`, repair outcome, episode report) is dormant and is not counted as live capability. AIR-770 is changing that chain; this report does not assess the new chain.

## 5. Four product requirements

| Requirement | Finding on `e91c8b8` |
| --- | --- |
| Identity at admission | Admission paths exist and the admission coordinator is targeted (L10). But a Film row is also created outside admission by the Producer `film_facts` unit (no `requireExisting`, `writeFilmFacts` upserts) and from the sealed watchlist [S]. Documented, so IC, but "admission only" is not true. |
| Canonical localization | Titles overlay from canonical `film_dimension` (compliant). Non-title metadata for programme members and all model input come from document copies (F1, F2). A static code dictionary (P2) is a parallel Person-name authority. **Partially met.** |
| Global search | **Not assessed.** No search route was traced. Unknown, not a pass. |
| Universal lifecycle | Not demonstrable from this audit: whether prediction and enrichment queues cover every admitted Film regardless of EPG or watchlist membership was not traced (queue rebuild UNK; Catalog Enrichment control state UNK). Ratings coverage gating prediction eligibility was **not found** in the paths read. **Unknown.** |

## 6. Verdict on global-catalog readiness

**Not demonstrated ready.** Established: the Film identity read path and the canonical title overlay are targeted and fenced; no competing live R2 authority for Film or Person facts was found in healthy paths. Not established: canonical Film as the single input to Predictions (it is not, F1), global search, universal lifecycle coverage, and Person identity (ADR 0236 not delivered). The gaps in F1, F3, F6 and L1–L3 are the ones that would force a global catalog to inherit a copy-of-metadata or full-scan dependency. This is a finding for the owner's decision, not a gate on other work.

## 7. Documentation and header drift found

- `src/film-aggregate-route.js:1` says "DORMANT: registered by nothing", but `src/worker.js:2965` registers the route. [V]
- `src/canonical-person-mutation-producer.js:1`, `canonical-epg-person-producer.js:3`, `identity-evidence.js:2` and `letterboxd-admission-d1.js:1` carry "dormant/not bundled" headers although `build.mjs` bundles them [S]. Reachability in this report follows `build.mjs`, not headers.
- Persistence document line 161 ("first natural chain run unproven") may disagree with its own banner [S].
- `migrations/README.md` does not use the words "on hold"; this report reads "not applied" as the status.

## 8. Proposed work items (not registered; Roadmap reconciliation decides)

| ID | Scope | Evidence | Acceptance | Existing coverage |
| --- | --- | --- | --- | --- |
| S1 | Replace whole `discovery_admission` scans with targeted admission reads in `/api/catalog/available`, `POST /api/catalog/watched`, the programme catalog part and detailed pipeline status | F3 | No `readCatalog` on those routes; fixture proves identical answers | None |
| S2 | Single-film page and watchlist: stop loading the whole view index, programme and watchlist for one Film; bound the N+1 | F4, F5, F7, F8 | Statement count independent of catalog size, proved offline | None |
| S3 | `/film/tmdb_<n>` status from `film_external_id` | F6 | No whole-document read on a cache miss | None |
| S4 | Retire dead projector tables and misleading dormant headers | section 4, section 7 | Reference check, then a reviewed migration or comment fix | None; migration needs AIR-770 sequencing |
| S5 | Owner review overlay as a bounded keyed read, no whole-set replace | P3, F10 | Single-entry write; row-count-independent read | Person stream partially |
| S6 | Events: create-only write for all events | E3 | Test | Events stream |
| — | Predictions candidate input from canonical Film | F1 | See AIR-748/768 | **Covered**: AIR-768, AIR-748 |
| — | Person parallel authorities | P1, P2 | See ADR 0236 | **Covered**: Person stream (AIR-752–767), AIR-623 for Admin |
| — | Events ordering | E1 | `0057` window | **Covered**: AIR-770 |
| — | Ratings/Letterboxd mutable document authorities | L1–L9 | Needs a Concept Review; not an atomic item | AIR-771 target; AIR-624 is a different scope |

No ADR is created or changed here. If S5 or the Ratings direction needs a material choice it goes through the Concept Review workflow.

## 9. Open unknowns

Production row and byte counts (`discovery_admission`, `owner_review_entry`, `started_mark`, `ratings_view`, `ratings_document`, `published_epg_document`, `metadata_cache`); deployed revision and live authority markers; `catalog_enrichment_control` and identity-writer control states; whether `discovery.js:1493` and the direct R2 `discovery-resolution.json` CAS are reached; query shapes in `src/watchlist-d1.js`; global search; prediction-queue coverage of all admitted Films; stale-credit deletion; mark behavior on a Film merge.

## 10. Reproduction notes for the reviewer

- Predictions case: read `src/worker.js:44-56`, `src/published-epg.js:223-234`, `src/enrichment.js:1910-1940` and `:3043`.
- Sample at least: F3 (`src/discovery-authority.js:2003-2005`), F6, F4, L1–L3 and P3, and the R2 rows above.
- No screenshot, no data export, no production payload is included.
