# ADR 0243: One canonical Film search and read contract over every admitted Film, with a derived normalized search term index and a status-parity permalink

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-05, from `main` `2c5a063`  
**Approval source:** not documented  
**Related work:** [AIR-654](https://trello.com/c/ikRazN31); realizes decision 7 and INV-1, INV-3, INV-4, INV-5, INV-10, INV-12, INV-14 of [ADR 0237](0237-d1-native-target-architecture.md) (Accepted); inputs: the [accepted AIR-749 audit](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md) (sections 4.4, 5, F3 to F9), [query plan and load fixture](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md); parallel design, interface agreed and not a prerequisite: [AIR-775](https://trello.com/c/JrqUlFXd) (Proposed ADR 0241, one Film admission); held consumer migrations that this record neither revives nor waits for: [AIR-649](https://trello.com/c/AmxRHJOS), [AIR-651](https://trello.com/c/qOmC8529); independent: [AIR-623](https://trello.com/c/ogwMreGD), AIR-774/AIR-721 (Event consumers)  
**Supersedes:** None. It amends no Accepted record (decision 10).  
**Superseded by:** None

## Context

### What exists at `2c5a063` (read, not run)

The accepted audit and the [fixture note](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md) establish, with file references there:

- **There is no search over canonical Films.** The Main grid searches the watchlist members in the browser (never ids), Finds shows at most five non-member films that air with a fresh strong prediction (title and original only), and Admin searches `programme.films` of the pinned run in memory (ids included). Three disjoint collections. A Film that is not a member and has no show in the window is reachable only by an already known `/film/tmdb_<n>` address.
- **Each surface pays whole-document reads.** `/api/programme` decodes `programme.json` and `watchlist.json`; Admin decodes the programme document per request; `filmDocumentStatus` builds a whole-document owner map (audit F6, F8, F9).
- **No indexed read by canonical identity exists as a named function.** `getById`, `getByLID` and `getByTmdbId` are conceptual in ADR 0237. The nearest code is `resolveFilmIdentity` (typed verdicts, bounded rounds, redirect chains, retirement ledger), `readFilms` (up to 200 ids) and `catalogFilmIdentityBridge`.
- **No stored normalized title and no index on any title text.** `film_alias.value`, `film.original_title` and the effective title (`film_dimension` `localization` value) are unindexed raw strings. The product normalization (ё→е, Latin diacritic strip, locale lowercase, non-alphanumerics collapsed) exists in four private variants; SQLite `lower()` folds ASCII only, so it cannot be an SQL index expression (fixture, section 2).
- **Titles are computed privately in six places** (programme presentation reads provisional localization rows only; non-member Film page; Admin; the Ratings Events bridge; Started marks; Finds). Only the writers and the aggregate `display` section use the shared `resolveLocalization`.
- **`/film/<film.id>` does not exist.** The route regex excludes `:`; the permalink is `tmdb_<n>` or a Letterboxd id.
- **No test proves parity** between the three searches and the permalink for one Film.

### Problem and cause

The visible symptom is that most admitted Films cannot be found. The cause is not a missing UI: each collection is the by-product of a document (programme, watchlist, catalog copy) whose membership was never meant to be the catalog boundary, and the canonical Film tables have no addressable text index. A fourth projection over the same documents would repeat the cause. The cause to remove is "the searchable set is whatever a document happens to hold"; the premise to keep is ADR 0237: D1 canonical Film is the single source, reads are indexed and bounded (INV-14), and an ordinary read writes nothing (INV-3).

### Concept Review outcome

The card states that the product collection (all admitted Films), the canonical Russian-first title and the indexed bounded contract are already decided, and asks for a brief only where a material fork remains. Checked:

| Candidate fork | Disposition |
| --- | --- |
| Search all admitted Films, one result per `film.id` | Decided (ADR 0237 decision 7; owner direction 2 and 5 December 2026). Not asked again |
| Projection over the aggregate versus direct indexes | **Not a free choice.** A normalized key is necessary for any indexed search whatever structure holds it (fixture section 2); the real alternatives are compared in Alternatives. Engineering decision, justified here |
| Matching semantics (token prefix versus substring) | Product-visible, consequential: **Owner choice C1** |
| Permalink shape for Films without a TMDB claim | Product-visible: **Owner choice C2** |
| Which store decides the HTTP status of `/film/<id>` | Needs an approved ownership contract (audit 4.4): **Owner choice C3** |

Everything else (term table shape, caps, statement budget, cursor encoding, module layout) is an engineering detail delegated to the executor and reviewer.

## Decision

This record defines the contract and its delivery graph. Nothing is delivered, deployed, activated or applied by it. Physical names and the migration number are not fixed here and none is reserved.

### 1. The searchable collection

The collection is **every canonical `film` row that is not a redirect source**, one result per `film.id`. It is defined by the Film/Person domain and by nothing else:

| Case | Contract |
| --- | --- |
| Admitted Film with no membership, show, rating or prediction | A result. Membership, availability, personal and prediction facts are optional filters, sorts and display fields, never the boundary (INV-9, INV-10) |
| Redirect source (merged Film) | Never its own result. A query matching its ids or terms returns the survivor once (INV-12; reuse the redirect rules of `resolveFilmIdentity`, depth 8, cycle typed) |
| Retired TMDB identity (retirement ledger) | Not listed. Exact-id lookup returns the typed `retired` verdict (HTTP 410) |
| Identity conflict (two owners of one id, untrusted-only claim) | Never resolved by guess. An id query returns a typed `conflict` or `unverified` item with the competing `film.id` values and no result is chosen; title queries list the Films normally |
| Pending admission, Discovery observation, rated candidate, lid awaiting identity | **Not a Film.** Never searchable, never a permalink (ADR 0237 decision 3; ADR 0241 decision 1) |
| Policy exclusions (documentary and concert fences, TV identities `tmdb_tv`, non-film screenings) | These are lifecycle or identity-class rules, not catalog rules: a TV identity is not a Film row; a Film excluded from prediction stays searchable. No exclusion is added to the catalog by this record |

### 2. One normalization, one display title

- **One pure normalization** (`normalizeFilmSearchText`), a single module served to the Worker, the browser and the tests (the pattern of `film-availability.js`): the existing product fold of `normalizeSearch` (Latin diacritics stripped, ё→е, `ru` locale lowercase, non-letter and non-digit runs collapsed to one space). It replaces the four private variants; `findsTitleKey` (a suppression key whose semantics differ and which Finds keeps) is not silently changed, only measured against the shared module in S1.
- **One display title read.** `displayTitles(filmIds[])` reads the **stored effective localization** of ADR 0218 decision 3 (the output of the existing `resolveLocalization`: owner, then reviewed dictionary, then automatic by the existing source order, with the owner-conflict result preserved) and falls back, in order, to `film.original_title` and then to a typed `title_missing` (a `film:` id is shown only as a last visible label and is never searched as a title). It reads at most 200 ids per call, with the chunking of `readFilms`. This contract does not change the precedence or the automatic source order (ADR 0224 leaves title localization unchanged); whether the automatic order should prefer a Russian-language source is a localization question and is listed in decision 11, not decided here.
- **No private naming authority.** The programme presentation, the non-member Film page, Admin, Started marks, Finds' display value and the Ratings Events bridge move to this read in their own consumer cards (decision 8). Historical Event payloads keep their stored text (INV-11).

### 3. The indexed search term projection (justified bounded projection, ADR 0237 decision 5)

**Why a projection.** A normalized key cannot be derived in SQL (`lower()` is ASCII-only; fixture section 2) and an FTS5 table does not by itself reproduce the product fold (fixture section 2), so a stored normalized key is necessary. Computing it on read means scanning every title, which INV-14 forbids. This is the necessity proof required by compute-first; it is not a convenience copy.

**Shape (conceptual).** One derived table keyed by `(term, film_id, kind)`, clustered by the term: a `name` row per normalized full name and a `token` row per distinct normalized token. Names come from the effective title, `film.original_title` and every `film_alias` value. Identifier search does **not** use this table: supported ids resolve through `film_external_id` (`film_external_id_by_scheme_value`, `film_external_id_one_trusted`) and `film_redirect` (decision 4). The fixture plan (20,000 Films, about 10.5 rows per Film) is `SEARCH ... USING PRIMARY KEY` for exact, prefix and token-prefix queries, with a sort only over the capped candidate set.

**Owner, writer, consistency, lifecycle.**

| Aspect | Contract |
| --- | --- |
| Owner and writer | The canonical Film writers that already change the inputs (alias writes, the projection-aware localization write of ADR 0218 decision 3, the admission commit of ADR 0241, the Film merge in `applyLink`). One exported statement builder (`searchTermStatements(film inputs)`); no new producer, queue or service |
| Consistency | Terms are written **in the same fenced batch** as the input they derive from (Film revision CAS, owner-review fence for the title). A merge moves or deletes terms in the same transaction that moves the aliases. A stale term (input changed, term not) can only be produced by a historical write that predates the builder |
| Read-side guard (no repair on read, INV-3) | Hydration re-normalizes the displayed names of the page's Films and drops a hit whose term the current names no longer produce; the drop is counted and reported as `index_lag`. A **missing** term (a false negative) cannot be detected on read: it is found by the coverage check below |
| Coverage check and repair | A named, bounded, fenced reconciler (dry-run, per-run cap, own receipt kind, pre-image restore: the pattern of ADR 0218 stage 4) compares every Film's expected terms with the stored ones and repairs differences. It also performs the historical backfill. It is a production write and needs its own L2 contract or L3 owner GO, which this record does not grant |
| Freshness | A title, alias or metadata change is searchable when its batch commits, with no EPG republication and no invalidation step. A newly admitted Film is searchable when the admission commit lands. No time-based refresh exists to tune |
| Retirement | The projection is derived, droppable and rebuildable from `film`, `film_alias` and the effective title. It retires when the contract is replaced; there is no second authority and no R2 copy |
| Cost | Order of 10 rows per Film (fixture), about 150 000 rows at the historical 13 600 to 14 000 Films. Index writes count in `rows_written`; under the Workers Paid baseline this is a recorded measurement, not a GO/NO-GO threshold (AGENTS.md). Re-measure with real titles in S2 |

### 4. Queries, ranking and bounds

**Request.** `q` (at most 200 characters after normalization, at most 8 tokens), optional filters, sort, `limit` (1 to 50, default 25) and an opaque `cursor`. The search is a new read route; it is owner-Access protected like the rest of the site and writes nothing (it is added to `tests/get-write-audit.mjs` with no baseline entry, ADR 0107).

**Query classes** (decided from the query text, all ordinary indexed reads):

1. *Supported identifier.* `tmdb:<n>`, `tmdb_<n>`, `film:<id>`, `lid:<code>`, `boxd.it/<code>`, a Letterboxd film URL, or a bare positive integer (a TMDB candidate that also runs as a title query). Resolved by the typed identity read (reuse of `resolveFilmIdentity`: no new alias resolution, no anti-join over legacy keys). Verdicts and HTTP semantics are those of decision 5. A hit ranks 0.
2. *Title.* Normalize, then rank 1 exact normalized name, rank 2 name prefix, rank 3 every token matches a token prefix (AND). Tiers run in order and stop at the page limit. Rank 3 drives from the first token's term range and checks the other tokens by key probe; the candidate scan per request has a cap.
3. *Both* for a bare integer: the identifier hit first, then title hits, de-duplicated by `film.id`.

**Bounds.** At most 3 tier statements, one hydration chunk, one marker check and at most one statement per requested optional domain: on the order of 8 to 15 statements per page, independent of collection size (fixture section 4, an estimate until S5 measures D1). The per-tier candidate cap and the minimum-token rule are **provisional engineering defaults** set from a D1 measurement in S5. A query that hits the cap returns the rows found with `coverage: "partial"`, never a silent truncation presented as complete.

**Dedup and order.** One result per `film.id`: the best rank across all matched names wins and the matched name kind (`title`, `original`, `alias`, `id`) is reported. Order is `(rank, normalized effective title, film_id)`, a total order over stable keys.

**Pagination.** Keyset cursor over `(rank, title key, film_id)` plus a query digest and the Film/Person marker generation. No snapshot is held: pages do not repeat or skip a Film that stays in the collection; a Film admitted between pages may appear on a later page. A cursor from another query digest is `400`; one from another marker generation is `409 stale_cursor` (the behavior of the Admin cursor today). Filters and sorts are part of the digest.

**Filters and sorts.**

| Facet | Mechanism | State |
| --- | --- | --- |
| Watchlist membership | `watchlist_film` by `film_id` (primary key), or the Watchlist domain seam | Available, `film.id`-keyed |
| Availability now | the published generation | **Capability `unavailable` until availability is related to `film.id` at write** (ADR 0237 decision 2). Today `published_epg_member` is keyed by the published storage id; the search does not translate keys at read time (INV-3, INV-4) |
| Rated, watched | Ratings domain | `unavailable` until personal facts are attributed to `film.id` (ADR 0237 decision 4) |
| Has prediction, predicted rating | Prediction domain | `unavailable` until prediction ownership by `film.id` (ADR 0237 decision 4, AIR-768) |
| Year, runtime, genre | `film_metadata` by hydrated id | Post-filter on a bounded candidate set only; not an index claim, reported `partial` when the cap truncates |

A facet whose domain is not yet keyed by `film.id` is reported as a typed capability `unavailable`, never approximated through a title match or an alias bridge. The contract therefore depends on delivered domain contracts only for the facet that needs them (card requirement); basic identity and title search needs none of them.

### 5. Detail, permalink and status parity

- **Detail** is `GET`-by-identity: the existing typed identity read gives the verdict; sections (display, metadata, credits; optional watchlist, availability, personal, predictions, history) are the optional composition of ADR 0216, with the typed `present`, `absent`, `unknown`, `partial`, `conflict`, `unavailable` vocabulary and the budgets of ADR 0216 decision 7. The aggregate stays optional; nothing here requires it, and AIR-649 and AIR-651 keep their own held scopes.
- **Every Film has a permanent permalink independent of membership, Finds, EPG, personal facts or predictions** (**Owner choice C2**): `/film/tmdb_<n>` when the Film has a trusted TMDB movie claim (the existing AIR-387 permalink, unchanged), otherwise `/film/<film.id>` with the id URL-encoded. A Letterboxd id and any other alias remain accepted and resolve to the same page. The route regex accepts the encoded form.
- **Status** of the HTML document and the API twin is decided by the **canonical identity verdict**, not by membership of a published document:

| Verdict | HTTP |
| --- | --- |
| `found`, `redirected` | 200 |
| `absent`, malformed `tmdb_<n>` | 404 |
| `retired` | 410 |
| `conflict`, `unverified`, `cycle` | 409 |
| `unavailable`, any fault | 200 (the page decides; nothing is proven absent), as today |
| `invalid` | 400 on the API |

**Parity with today (audit 4.4).** The current order decides member identity and member-owner conflicts before the catalog. Under the canonical rule membership no longer sets the status. The one behavioral difference is the `409` produced when two published records link the same TMDB number: the unique index `film_external_id_one_trusted` makes two trusted canonical owners impossible, so that `409` is a property of programme documents, not of canonical identity. It becomes a data-health observation of the programme record (owner-visible), not an HTTP status. Everything else is expected to match; **S6 proves it with a fixture table of the old order against the new verdicts and lists every divergence for the reviewer.** This is **Owner choice C3**; accepting this ADR with option C3-A is the approved ownership contract the audit asks for.

### 6. Typed negative and fault semantics

- Absence is reported only from the owning domain (INV-5): `absent` for a Film comes from a complete identity read, never from a failed or capped search. An empty page is `present` with `total unknown`; the search never claims "no such Film" for a title query, only for an exact-id verdict.
- `partial`, `conflict`, `unavailable` and `unverified` are preserved in the item and the envelope. A marker that is held, closed or moved is a typed `503` or `409`, never an empty list.
- No external call and no write on any path (INV-3). The search never triggers admission, enrichment or repair; a Film found only in a source domain (observation, pending admission) is not a result.

### 7. Detail, history, Admin read model and enrichment fields stay distinct

| Read | Contract |
| --- | --- |
| list/search item | `film.id`, display title, matched kind, original title, year, poster reference, permalink, optional membership flag and typed per-facet capability. No credits, no history |
| detail | decision 5 sections, individually typed |
| history (predictions and rating versions) | [AIR-651](https://trello.com/c/qOmC8529) scope; linked from the detail page, not part of search |
| Admin read model | Admin search uses the same contract; its programme queues, health and limbo views keep their own pinned programme snapshot until their own card (audit F9, no duplicate of [AIR-623](https://trello.com/c/ogwMreGD)) |
| independent enrichment fields (credits, poster, localization state) | read through their own domain seams with their own typed states; a missing field never hides the Film |

### 8. Consumers and retirement

| Replaced or changed path | Disposition | Exit condition and proof |
| --- | --- | --- |
| Four private normalizers (`normalizeSearch`, `normalizeTitle`, `fold`, and the diacritic gap of `findsTitleKey`) | Retire into one shared module | One module; fixture of the product fold passes in Worker, browser and Admin tests; a code search finds no other fold |
| Main grid title match as the only catalog search | Add: Main gets the all-Films search through the contract; the programme browsing grid and its show filters stay as they are | A non-member, no-show, no-rating Film is found from Main (S7); no change of Finds or Watchlist semantics |
| Admin in-memory `AdminQuery.searchFilms` over the programme snapshot for free-text and id search | Migrate to the contract; programme queues keep the snapshot | Admin finds the same Films as Main for one fixture (S8); snapshot used only by queues, health and limbo |
| Private title computations (programme presentation reading provisional rows only, `PAGE_FILM_SQL` title select, `adminFilmRecord` title, `ratingsFilmLabels`, `catalogStartedFilm`, Finds display value) | Migrate to `displayTitles` | Per consumer card: one fixture, every consumer shows the same title (ADR 0237 decision 11 row 7). The Events consumer is AIR-774/AIR-721; this record only supplies the read |
| `filmDocumentStatus` member-first order and the whole-document `memberTmdbOwners` map | Retire after S6 parity | No status path reads a published document; `published_epg_member` is not consulted for status |
| Client `resolveFilm` mirror of the server order | Simplify to the contract verdicts | One verdict table, tested in both |
| F3 `catalogAvailable` skeleton projection, `catalogLidTmdb`, `findsTitleSuppressor`, `catalogBridgeIds` | **Not changed.** They serve Finds suppression and the lid bridge, not search; point-read cost fixes for `watched` and pipeline status are independent atomic items (audit 4.4), never silent semantic changes | Out of this record |
| F4 and F8 (`/api/catalog/film`, `/api/watchlist` whole-document loads) | Out of scope; they belong to the held AIR-649 consumer migration and to read-cost items registered separately if needed | Not revived here |

### 9. Delivery graph (no card is created, no SQL number reserved)

```mermaid
flowchart TD
    s1["S1 shared normalization module and fixtures (pure, no schema)"]
    s2["S2 inert search term schema, own migration and offline proof"]
    s3["S3 term statement builder in canonical writers, dormant, plus coverage checker"]
    s4["S4 bounded reconciler and backfill (L2 or L3 gated apply)"]
    s5["S5 search read route and displayTitles, dark, measured on D1"]
    s6["S6 permalink and status unification with F6 parity table"]
    s7["S7 Main all-Films search UI"]
    s8["S8 Admin search and detail by film.id"]
    s9["S9 title consumers: programme, Events, Started, Ratings bridge (own cards)"]
    s10["S10 retirement of private normalizers, snapshot search and document status paths"]
    adm["AIR-775 admission commit (parallel, interface only)"]
    s1 --> s2 --> s3 --> s4 --> s5
    s1 --> s5
    s5 --> s6
    s5 --> s7
    s5 --> s8
    s5 --> s9
    s6 --> s10
    s7 --> s10
    s8 --> s10
    s9 --> s10
    adm -.->|"calls the S3 builder in its commit batch"| s3
```

Real prerequisites: S5 needs the schema applied (S2) and the backfill proven by the coverage check (S4); S7 to S9 need S5; S10 needs S6 to S9 each accepted. The interface to AIR-775 is one function (the S3 builder invoked in the admission commit batch); AIR-775 can start before S3 exists and is not blocked by it, and S3 is not blocked by AIR-775. **Schema apply, backfill, activation and each cutover are separate owner-authorized production steps (L2/L3); an Accepted ADR authorizes the implementation of S1 to S3, S5 to S9 as offline and dark delivery.** The new route is additive and needs no feature flag; if a flag appears in implementation, the removal card is created first under the flag lifecycle.

### 10. Cross-ADR clause dispositions

| Record and clause | Disposition |
| --- | --- |
| ADR 0237 decision 7 and INV-10, INV-14 | Realized and detailed here; no change |
| ADR 0216 (aggregate, typed vocabulary, budgets, decision 7), "computed per request" | Retain; the aggregate is optional composition |
| ADR 0216 decision 5 `personal` and `predictions`, decision 6b | Not touched; search facets that need them report `unavailable` until the domain ADRs amend them (ADR 0237 decision 9) |
| ADR 0217 decision 3, ADR 0241 (admission, typed states) | Retain; search reads committed Films only |
| ADR 0218 decision 3 (effective localization projection) | Retain; it is the display-title input |
| ADR 0224 | Retain; automatic order unchanged |
| ADR 0203, 0186 (membership) | Retain; membership is a filter by `film.id` |
| ADR 0107 and the read-side-effect baseline | Retain; the new route adds no baseline entry |
| ADR 0230 and the Events stream | Not touched; Events consume `displayTitles` in their own cards |
| AIR-387 permalink contract (docs, not an ADR) | Extended additively: `/film/<film.id>` for Films without a TMDB claim, status by canonical verdict; `tmdb_<n>` unchanged |

No Accepted ADR is amended or superseded. The status change of decision 5 is a new contract for a route, with its parity table, accepted or rejected as part of this record's option C3.

### 11. What is not decided here

- No schema, migration number, flag, Scheduled Task, backfill, apply, cutover or production read.
- No UI design; S7 and S8 own it, with Visual QA.
- The facet contracts for availability, personal and prediction fields (they follow their domain ADRs, AIR-768, AIR-769 and the personal-facts ADR).
- Whether the automatic localization source order should prefer a Russian-language source for titles (ADR 0224 leaves it unchanged); the display read is correct for either answer.
- The exact candidate cap, minimum token length and statement budget (measured in S5 on D1).
- The people and plot search scopes of the Main grid: they stay client-side over the programme grid until Person search (ADR 0236 reverse filmography) and a plot index have their own decision.

## Owner choices (questions for the Product Owner, one at a time)

**C1. Matching semantics.** *Problem:* today's grid matches any substring of a token; an index can answer prefixes, not arbitrary substrings.

| Option | Behaviour | Consequence |
| --- | --- | --- |
| **C1-A (recommended)** | Exact name, name prefix, every query token is a prefix of some name token. `кар` finds `Каратэ-пацан`; `рат` does not find `Каратэ` | Fully indexed, bounded, one contract for Main and Admin. Loses mid-word matches the current grid allows over members; for the all-Films search only |
| C1-B | Keep substring matching | Needs a scan of every name (a table scan over about 150 000 term rows or the titles themselves) per query; contradicts INV-14; or a trigram index several times larger than C1-A, justified by no measured need |
| C1-C | C1-A, plus substring only inside the already ranked candidate set | Same index; finds mid-word matches only among candidates that already matched another token; partial and confusing |

Within the member-only programme grid nothing changes (it keeps the current client matching) until its own consumer card.

**C2. Permalink of a Film without a TMDB movie claim.** C2-A (recommended): keep `tmdb_<n>` where a trusted TMDB claim exists and use `/film/<film.id>` encoded otherwise; no URL migration, every Film has one. C2-B: make `/film/<film.id>` canonical for every Film and treat `tmdb_<n>` as an alias; one shape, but every existing link and the shared `return`-parameter flows change.

**C3. Which store decides the status of `/film/<id>`.** C3-A (recommended): the canonical identity verdict; the publication-owner `409` for two programme records linking one TMDB number becomes a data-health observation. C3-B: keep the member-first order and add the canonical verdict after it; preserves the document-era `409` and the whole-document owner map, so no read-cost fix and a second authority for status.

## Acceptance matrix

Each row is proved by tests on the real schema in the delivery slice named; production claims need a bounded observation or a natural run.

| Scenario | Proof (slice) |
| --- | --- |
| A rated-only Film, a Film with no membership, no show, no rating and no prediction, and a Watchlist member are all found; each appears once | Fixture over `film` (S5) |
| One Film with a Letterboxd id, a TMDB id, three aliases and an original title is found by each; one result | Alias and id fixture (S5) |
| A merged Film's old id, alias and title return the survivor once; a redirect cycle is typed, not a loop | Redirect fixture (S5) |
| Id conflict and untrusted-only claim return a typed item and choose nothing; retired returns `retired` and is not listed | Verdict table (S5, S6) |
| A pending admission and a Discovery observation are not results and have no permalink | Negative test (S5, S6) |
| Main, Admin and the permalink agree on title and aliases for one fixture; owner override and English fallback respected; owner conflict preserved | Parity fixture (S7 to S9) |
| Stable pagination: no duplicate, no skip across pages; query digest and marker generation checked | Keyset test with an insert between pages (S5) |
| Bounded reads: statements per page do not grow with the collection; the capped query returns `partial` | Statement-count test at 1 000 and 20 000 Films (S5) |
| Normalization conformance: ё→е, Latin diacritics, case, punctuation, in Worker, browser and Admin | Shared fixture (S1) |
| Term writes: same batch as the input; merge moves terms; a stale term is dropped at hydration and counted; a missing term is found by the coverage check | Writer and reconciler tests (S3, S4) |
| No external call, no GET write, route registered in the audit with no baseline entry | `tests/get-write-audit.mjs` (S5) |
| Facets keyed by a domain not yet on `film.id` report `unavailable` and are never approximated | Capability test (S5) |
| Status parity: every row of the old `filmDocumentStatus` order mapped to the new verdict; divergences listed | Parity table (S6) |
| Old consumers: Finds, Watchlist, `catalogAvailable` bridge and suppression behave as before | Existing suites stay green (all slices) |
| Retirement: no second normalizer, no snapshot-based free-text search, no document-based status | Reader and writer inventory with zero hits (S10) |

## Alternatives considered

- **A. Derived normalized term index in D1 (selected).** Indexed, bounded, rebuildable, one writer path already present; costs about 10 rows per Film and a new derived table with a coverage check.
- **B. FTS5 virtual table.** Rejected as the default: it needs the same pre-normalization (the fixture showed `ёжик` not matching `ежик`), adds shadow tables and a tokenizer contract with limits on D1 that are not verified here, and gives ranking this record does not need. Reopened only if S1/S2 conformance shows a measured benefit; the ADR contract (query classes, ranking, cursor) does not change.
- **C. Scan with a cap, normalizing in the Worker.** Rejected: violates INV-14; the collection grows with every admission.
- **D. Another projection over the aggregate or the programme document.** Rejected: it repeats the cause (the searchable set is a document's membership) and keeps the whole-document reads.
- **E. A shared Film aggregate as the search source.** Rejected: ADR 0237 makes the aggregate optional and forbids it as a required read.
- **F. Do nothing.** Rejected: the product requirement and ADR 0237 decision 7 are not met and the three searches keep diverging.

## Consequences

One contract makes Main and Admin agree by construction, makes every Film reachable, and retires four normalizers, six private title computations and the document-based status. Cost: a derived table with about 10 rows per Film, a new writer obligation (term statements in every batch that changes a title, alias or merge), a reconciler with a production write gate, a deliberate loss of mid-word substring matching in the all-Films search (C1), a status behavior change for a document-era `409` (C3) and a new permalink shape for Films without a TMDB claim (C2). Risks: titles are skewed (many short tokens), so the cap and `partial` matter and must be measured on D1; facets stay `unavailable` until their domains are keyed by `film.id`, so the first Main experience is title and id search plus membership; the term index must never become a second identity authority, which is why it holds no id and decides nothing.

## Recovery and migration boundary

This record is documentation only; reverting it changes no data. The derived table is droppable and rebuildable; dropping it makes the new search route answer `unavailable` while the existing grids are untouched. Code rollback never reverts D1, R2, markers, Access or schedules. The schema apply, the backfill (reconciler) and every consumer cutover are separate owner-authorized production operations; an Accepted ADR authorizes none of them.

## Evidence

- **Original decision:** [AIR-654](https://trello.com/c/ikRazN31) owner disposition of 5 December 2026 (restart, Freeze lifted, new scope).
- **Implementation:** none.
- **Dated verification:** [query plan and load fixture](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md) (offline, synthetic, 5 December 2026), and the accepted audit (code inspection at `e91c8b8`; the consumer map above re-read at `2c5a063`).
- **Uncertainty:** no D1 measurement; the SQLite `lower()` and FTS5 facts are from a local SQLite build and are to be verified in S1; the real title skew and Film count are not read; availability, personal and prediction facets depend on domain contracts not yet delivered; the owner's C1 to C3 answers are open.

## Follow-ups

Atomic cards S1 to S10 are registered at roadmap reconciliation after the owner decision; this record registers none. Interface to [AIR-775](https://trello.com/c/JrqUlFXd): the S3 builder. Event consumers: AIR-774 and AIR-721. Read-cost items for F3 lookups, F4 and F8 are separate. Documentation to update with the owner's decision: [UI and read models](../architecture/ui-and-read-models.md), [Film/Person lifecycle](../architecture/film-person-lifecycle.md), the [catalog API reference](../reference/api/catalog.md) and the [D1 schema contract](../reference/data/d1-schema.md) at implementation.
