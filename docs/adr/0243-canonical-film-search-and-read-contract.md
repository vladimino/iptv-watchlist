# ADR 0243: One canonical Film search and read contract over every admitted Film, with a derived normalized term index, an index-order resumable traversal and a verdict-based permalink

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-05, from `main` `2c5a063`; revised 2026-12-05 after the owner's design review of PR 1250 (HEAD `c81656a`)  
**Approval source:** not documented  
**Related work:** [AIR-654](https://trello.com/c/ikRazN31); realizes decision 7 and INV-1, INV-3, INV-4, INV-5, INV-10, INV-12, INV-14 of [ADR 0237](0237-d1-native-target-architecture.md) (Accepted); inputs: the [accepted AIR-749 audit](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md) (sections 4.4, 5, F3 to F9) and the [traversal and query plan fixture](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md); parallel design, interface only and not an activation condition: [AIR-775](https://trello.com/c/JrqUlFXd) (Proposed ADR 0241, one Film admission); held consumer migrations that this record neither revives nor waits for: [AIR-649](https://trello.com/c/AmxRHJOS), [AIR-651](https://trello.com/c/qOmC8529); independent: [AIR-623](https://trello.com/c/ogwMreGD), AIR-774 and AIR-721 (Event consumers)  
**Supersedes:** None. It amends no Accepted record (decision 11).  
**Superseded by:** None

## Context

### What exists at `2c5a063` (read, not run)

The accepted audit and the [fixture note](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md) establish, with file references there:

- **There is no search over canonical Films.** The Main grid searches the watchlist members in the browser (never ids), Finds shows at most five non-member films that air with a fresh strong prediction (title and original only), and Admin searches `programme.films` of the pinned run in memory (ids included). A Film that is not a member and has no show in the window is reachable only by an already known `/film/tmdb_<n>` address.
- **Each surface pays whole-document reads** (`/api/programme`, the Admin snapshot, the `filmDocumentStatus` owner map; audit F6, F8, F9).
- **No indexed text read exists.** `film_alias.value`, `film.original_title` and the effective title (`film_dimension` `localization` value) are unindexed. The product normalization (ё→е, Latin diacritic strip, locale lowercase, non-alphanumerics collapsed) exists in four private variants, and SQLite `lower()` folds ASCII only, so it cannot be an SQL index expression (fixture section 2).
- **Identity reads are typed but not named as the ADR 0237 seams.** `resolveFilmIdentity` returns `found`, `redirected`, `absent`, `retired`, `conflict`, `unverified`, `cycle`, `unavailable`, `invalid`; its failure payload carries a `reason` code and **no competing ids**. `parseTypedFilmId` accepts only `tmdb_<n>`, `tmdb_tv:<n>`, `film:<id>` and a bare Letterboxd id; it accepts no other spelling.
- **The canonical title responsibility is `resolved()` in `src/canonical-read-model.js`** (owner evidence read with its authority proof, `owner_conflict` as a typed outcome with no lower tier chosen, then `resolveLocalization`). The stored `film_dimension` `localization` row is a **projection** of that responsibility (ADR 0218 decision 3), and ADR 0218 lists owner-only changes in `owner_review_entry` as reconciled separately. Six consumers compute titles without it.
- **Film merge has two writers:** `mergeFilms` (`src/canonical-mutations.js`) and `retireFilm` (`src/canonical-repository.js`, the `applyLink` path). Both copy `film_alias` rows to the survivor and then delete the source `film` row (its `original_title`) and its dimension rows (its effective title); neither keeps the source titles as alias facts.
- **`/film/<film.id>` does not exist.** The route regex excludes `:`.
- **No test proves parity** between the three searches and the permalink for one Film.

### Problem and cause

Most admitted Films cannot be found. The cause is not a missing UI: each collection is the by-product of a document (programme, watchlist, catalog copy) whose membership was never meant to be the catalog boundary, and the canonical Film tables have no addressable text index. A fourth projection over the same documents would repeat the cause. The premise kept is ADR 0237: D1 canonical Film is the single source, reads are indexed and bounded (INV-14), an ordinary read writes nothing (INV-3).

### Revision after the owner's design review

The review held the first version on five contract defects. They are corrected here and the fixture was extended to prove the central one: (1) a capped term-range read could omit eligible results and starve later ones; the traversal is now **resumable in index order** with an honest work bound and is proved against a brute-force oracle on a skewed fixture; (2) the pagination guarantee is stated honestly as live keyset semantics; (3) the title contract reuses the canonical title responsibility and separates authority, projection and freshness; (4) merge preserves source names as alias facts in **both** merge writers; (5) activation is gated on writer coverage and route readiness, not on AIR-775. Owner choice C3 was withdrawn (canonical identity authority is already decided by ADR 0237) and C2 was reframed.

### Concept Review outcome

| Candidate fork | Disposition |
| --- | --- |
| Search all admitted Films, one result per `film.id`; canonical Russian-first title; indexed bounded contract | Decided (ADR 0237 decision 7; owner direction 2 and 5 December 2026). Not asked again |
| Projection versus direct indexes | Not a free choice: a stored normalized key is necessary whatever structure holds it (fixture section 2). Engineering decision, justified in decision 3 |
| Canonical identity authority for status | Decided by ADR 0237; the programme-document status order is a transitional path to retire, not an option |
| Matching semantics, ordering, browse scope | Product-visible: **Owner choice C1** |
| Permalink shape | Product-visible: **Owner choice C2** |

Everything else (term table shape, work-bound value, cursor encoding, module layout) is delegated to the executor and reviewer.

## Decision

This record defines the contract and its delivery graph. Nothing is delivered, deployed, activated or applied by it. Physical names and the migration number are not fixed here and none is reserved.

### 1. The searchable collection

The collection is **every canonical `film` row that is not a redirect source**, one result per `film.id`, defined by the Film/Person domain and nothing else:

| Case | Contract |
| --- | --- |
| Admitted Film with no membership, show, rating or prediction | A result. Membership, availability, personal and prediction facts are optional filters and display fields, never the boundary (INV-9, INV-10) |
| Redirect source (merged Film) | Never its own result. An id query resolves it through `film_redirect` to the survivor (depth 8, cycle typed). **Old titles reach the survivor because merge preserves them as alias facts (decision 3), not because a derived row survived** |
| Retired TMDB identity (retirement ledger) | Not listed. An exact-id query returns the typed `retired` verdict |
| Identity conflict (two owners of one id, untrusted-only or unsettled claim) | Never resolved by guess. An id query returns a typed `conflict` or `unverified` item with the resolver's **reason code and no competing ids** (the current payload exposes none; a safe typed extension for the owner-only Admin detail is a separate decision and is not promised here). Title queries list the Films normally |
| Pending admission, Discovery observation, rated candidate, lid awaiting identity | **Not a Film.** Never searchable, never a permalink (ADR 0237 decision 3; ADR 0241 decision 1) |
| Policy exclusions (documentary and concert fences, TV identities `tmdb_tv`, non-film screenings) | Lifecycle or identity-class rules, not catalog rules: a TV identity is not a Film row, and a Film excluded from prediction stays searchable |

### 2. One normalization, one display-title read

- **One pure normalization** (`normalizeFilmSearchText`): the existing product fold of `normalizeSearch`. One module served to the Worker, the browser and the tests (the pattern of `film-availability.js`). It replaces `normalizeSearch`, `normalizeTitle`, Admin `fold`; `findsTitleKey` is a suppression key with different semantics that Finds keeps, and is only measured against the shared module in S1.
- **Authority, projection and index are three different things.**

| Layer | What it is | Who writes it |
| --- | --- | --- |
| Title authority | owner decisions (`owner_review_entry`, with its generation proof), reviewed dictionary rows, automatic localization sources (`film_localization_source`), `film.original_title`, `film_alias` facts | their existing writers |
| Title projection | the effective `film_dimension` `localization` row (ADR 0218 decision 3), the output of `resolveLocalization` at the time it was last written | the projection-aware writer in the same batch as source writes; the existing bounded reconciler (ADR 0218 stage 4) for owner-only and historical staleness |
| Search index | derived terms (decision 3), computed from authority and projection | the same writers (decision 3) |

- **`displayTitles(filmIds[])` reuses the canonical title responsibility** (`resolved()`): it reads the owner evidence with its authority proof and calls `resolveLocalization`, for at most 200 ids per call with the chunking of `readFilms`. It therefore returns the **current** title for every displayed Film even when the projection or the index is stale. Its typed result is: `{value, tier, source}` for a resolved title; **`title_conflict`** (owner values disagree, `ownerConflict` candidates kept, no value, **no fallback to a lower tier**); and **`title_missing`** (tier `none`) only when no tier has a value. A `title_conflict` item is still searchable by its other names and carries the typed conflict so the consumer shows it as a conflict. Only `title_missing` may display `film.original_title` as an explicitly labelled fallback; a `film:` id is a last visible label and is never searched as a title.
- **The Russian-first outcome and its policy seam.** The accepted product outcome is a canonical Russian-first display title with fallback (AGENTS.md, ADR 0237 INV-10). The single seam that decides it is the **automatic tier of `resolveLocalization`**: its fixed `AUTOMATIC_SOURCE_ORDER` (`letterboxd`, `tmdb`, `wikidata`, `epg`, `discovery`) and its candidate inputs carry no language, and ADR 0224 left title localization unchanged. Whether a recorded Russian-language source value exists today is not established by this record. The contract here is that every consumer, the index and Admin read the output of that one function; the Russian-first selection is a requirement on that function and its source provenance, delivered by one atomic localization card (no unrelated localization redesign). **That card is a prerequisite of the product acceptance of the Main search UI (S7), not of S1 to S6**: the search is correct for whatever the canonical title is, and the Russian-first outcome improves it without a contract change.

### 3. The derived term index (justified bounded projection, ADR 0237 decision 5)

**Why a stored key.** A normalized key cannot be derived in SQL (`lower()` is ASCII-only) and an FTS5 table does not reproduce the product fold by itself (fixture section 2). Computing it on read means scanning every title, which INV-14 forbids. That is the necessity proof required by compute-first.

**Shape (conceptual).** One derived table keyed by `(kind, term, film_id)`, clustered by that key, with a `src_mask` (title projection, original title, alias) and a second index by `(film_id, kind, term)`:

- a `name` row per distinct normalized full name of the Film (effective title, `original_title`, every alias);
- a `token` row per distinct normalized token of those names.

`src_mask` is how **match provenance** is recovered: the row that positions a result tells which of title, original or alias produced it. The index decides no identity and holds no id: supported ids resolve through `film_external_id` and `film_redirect` (decision 4).

**What the index contains and who keeps it current.** The index is derived from authority and projection, so its freshness is the freshness of the slowest input. The boundary is stated per input and the display title is never subject to it (decision 2):

| Input change | How the terms follow | Freshness |
| --- | --- | --- |
| New Film, `original_title`, alias write | The term statements are built by one exported builder and issued **in the same fenced batch** as the write | Searchable when the batch commits |
| Automatic or reviewed title source written through the projection-aware writer | Same batch as the projection row | Searchable when the batch commits |
| **Owner-only title change or revoke** (`owner-review-d1.js` replaces the whole owner set; the projection is not rewritten in that batch, ADR 0218) | Not in the owner write. **The existing localization reconciler is extended to rewrite the Film's terms when it repairs a stale projection** | **Transitional boundary: searchable by the new owner title after the existing reconciler pass.** Displayed titles are current at once (decision 2). Retired when the owner write becomes projection-aware under the Person/owner-review stream |
| Owner conflict | The conflicting owner values are not indexed as a title; the Film stays findable by its other names | Immediate |
| Film merge | See below | Searchable when the merge batch commits |

**One reconciler, not two.** No second permanent reconciler is added. The existing bounded localization reconciler (dry-run, per-run cap, own receipt kind, fenced pre-image restore) gains the term rewrite for the Films it already examines, and a **dry-run parity report** (expected terms from authority versus stored terms) that serves the historical backfill and the pre-activation coverage proof (decision 8). It is a production write and needs its own L2 contract or L3 owner GO, which this record does not grant.

**Merge is lossless in both merge writers.** `mergeFilms` and `retireFilm` (the `applyLink` path) each gain, before the source rows are deleted, statements that preserve the source's `original_title` and its effective title (as last projected) as **authoritative `film_alias` facts of the survivor** with provenance (source film id, merge time, which name), kind `merged_title`. The terms are then derived from alias facts like any other name; **a rebuild from authority reproduces the same results** and an old title, an old alias and an old id (through `film_redirect`) find the survivor. If the owner prefers not to keep merged titles searchable, the product contract is narrowed with owner approval instead; absent that, this is the contract.

**Retirement of the index.** It is derived, droppable and rebuildable from `film`, `film_alias` and the title resolution; no second authority and no R2 copy. Cost: order of 10 rows per Film in the fixture, about 150 000 rows at the historical 13 600 to 14 000 Films; index writes count in `rows_written`, a recorded measurement and not a GO/NO-GO threshold under the Workers Paid baseline (AGENTS.md); re-measure with real titles in S2.

### 4. Queries, ranking, complete traversal and pagination

**Request.** `q` (at most 200 characters, at most 8 tokens after normalization), optional filters, `limit` (1 to 50, default 25) and an opaque `cursor`. The route is owner-Access protected and writes nothing (registered in `tests/get-write-audit.mjs` with no baseline entry, ADR 0107).

**Input translation (pure, no lookup).** Before any read, the query is classified by a pure function, so the classes below never depend on an external call:

| Typed input | Becomes |
| --- | --- |
| `tmdb_<n>`, `tmdb:<n>` (`n` a positive integer of at most 12 digits) | a TMDB movie id candidate |
| a bare positive integer | a TMDB movie id candidate **and** a title query for the same text |
| `film:<id>` (the `FILM` grammar of `parseTypedFilmId`) | a canonical id candidate |
| `lid:<code>` or `boxd.it/<code>` (`code` matching the existing Letterboxd id grammar) | a Letterboxd id candidate |
| `letterboxd.com/film/<slug>/` | the slug is **not** a Letterboxd id and is never treated as verified: it is looked up only as an untrusted `letterboxd_slug` alias (ADR 0052) and returned as a typed `unverified` match |
| any other text, including a bare word that happens to fit the Letterboxd id grammar | a title query only. A bare Letterboxd id is accepted in the **route** (as today), never guessed in free text |

Id candidates go through the existing typed identity read (`resolveFilmIdentity`): no new alias resolution and no anti-join over legacy keys. A verified hit has tier 0.

**Title traversal.** A Film's *best match* is the earliest of three tiers: **1** a normalized name equal to the query; **2** a normalized name that starts with the query (name rows in term range); **3** every query token is a prefix of some token of the same Film (tokens may match different names of that Film, as the grid does today). Results are ordered by **(tier, matched term ascending, `film_id`)**: exact matches first, then the alphabetically ordered matched name, then, for tier 3, the alphabetically ordered first matching token of the first query token. This ordering is deterministic and meaningful for a reader, and it is **index order**: every page is a keyset range of one index, so the traversal is **exhaustive and resumable**.

**One result per Film, exactly the best match.** A candidate index row is emitted only if it is its Film's best row. Three probes on the by-film index decide it (no earlier tier row, no earlier row of the same tier for that Film, tier 3 conditions for the other tokens). Every probe is a covering-index range read restricted to that Film's few rows. The SQL must pin that index (`INDEXED BY`): the fixture showed the planner otherwise picks a scan of the whole term range for the "no earlier row" probe (fixture section 4), so S5 asserts the plan.

**Continuation and exhaustion contract.**

- A request visits candidate index rows in index order until it has `limit` results or a **per-request work bound** `W` of raw rows is spent (a provisional engineering default, set from a D1 measurement in S5; at most about four times `W` rows per request).
- The response carries `next`, the position of the **last row visited**, not the last row emitted. **`next` is absent if and only if the traversal is exhausted.** A request that hit the bound returns `workBound: true` with whatever it found, possibly **no items**, and a `next`; a client continues. A filtered empty intermediate page is therefore an honest, resumable page, never an undiscoverable tail and never an empty result.
- The bound limits cost per request and never completeness: concatenating all pages returns exactly the Films the oracle returns, in the same order (fixture section 3).
- No total count is returned (`total: unknown`), and a title query never claims "no such Film"; only an exact-id verdict can say `absent`.

**Filters, sorts, empty query.**

| Facet or mode | Contract |
| --- | --- |
| Watchlist membership | `watchlist_film` by `film_id` (primary key) as a per-row probe |
| Availability, rated or watched, has prediction | Typed capability `unavailable` until the domain relates its facts to `film.id` at write (ADR 0237 decisions 2 and 4); never approximated through a title match or an alias bridge |
| Year, runtime, genre | Per-row probe of `film_metadata` by id; reported with the same continuation contract |
| Sort | One sort: the match order above. No alphabetical-by-effective-title sort over the whole catalog is offered (it would need the title in the index key and is not in this contract) |
| Empty `q` | Rejected (400) unless at least one filter is given; a filter-only browse is ordered by `film_id` over the filter owner's primary key |

**Pagination semantics (live keyset, no snapshot).**

- **Data unchanged between requests:** every Film that matches appears exactly once, in order, and none is skipped.
- **Data changing between requests:** the position is a key, not a snapshot. A Film whose own best match (its tier or matched term, or a filter fact) moves from after the cursor to before it is **missed**; one that moves from before to after is **repeated**; **a Film whose terms and facet values did not change is never missed or repeated** (tested: fixture section 5, 937 concurrent mutations, zero deviations among unchanged Films). Clients de-duplicate by `film.id`. No snapshot infrastructure is built to promise more than a live system can keep. If the owner wants a stronger guarantee for a given surface, that is a separate trade-off (a pinned snapshot has a storage and invalidation cost this record does not take on).
- The cursor encodes the position, the query digest, the filter set and the authority generation. A different digest is `400`; an authority that moved is `409 stale_cursor`; a held or closed authority is `503`. These are authority transitions, not a data-stability claim.

```mermaid
flowchart TD
    q["q after pure translation"]
    cls{"query class"}
    idq["id candidate: tmdb, film, lid, slug alias"]
    ident["typed identity read: found, redirected, absent, retired, conflict, unverified, unavailable"]
    tq["title query: tier 1 exact name, tier 2 name prefix, tier 3 token prefixes"]
    scan["index-order scan of at most W rows, best-row probes on the by-film index"]
    hyd["hydrate page: displayTitles via resolved(), metadata, membership"]
    out["page: items, next cursor, workBound, typed capability"]
    q --> cls
    cls -->|"typed id"| idq --> ident
    cls -->|"free text"| tq --> scan
    cls -->|"bare integer: both"| idq
    cls -->|"bare integer: both"| tq
    ident -->|"found or redirected: one Film"| hyd
    ident -->|"absent, retired, conflict, unavailable: typed verdict item"| out
    scan --> hyd
    hyd --> out
```

### 5. Detail, permalink and status

- **Detail** is a typed identity read; sections (display, metadata, credits; optional watchlist, availability, personal, predictions, history) are the optional composition of ADR 0216 with its typed vocabulary and budgets. The aggregate stays optional; AIR-649 and AIR-651 keep their held scopes.
- **The canonical link of a Film is its permanent `film.id`** (**Owner choice C2**); this is the invariant. `tmdb_<n>` and a Letterboxd id are **backward-compatible external-id routes**: they are accepted forever, resolve to the same page, and every existing bookmark and `return` parameter keeps working. A route handler accepts the `film:<id>` grammar (colon literal or percent-encoded) in addition to its current shapes. **No consumer emits a `/film/<film.id>` link before the compatible route is deployed** (decision 8, S6 before S7 to S9).
- **Status** is decided by the canonical identity verdict, not by membership of a published document. HTML shell and API twin are different surfaces:

| Verdict | API twin (`/api/catalog/film`, search item) | HTML document `/film/<id>` |
| --- | --- | --- |
| `found`, `redirected` | 200 | 200 |
| `absent` | 404 | 404 |
| `retired` | 410 | 410 |
| `conflict`, `unverified`, `cycle` | 409 | 409 |
| `invalid` (malformed id) | 400 | 404 for a malformed `tmdb_<n>` or an id outside every accepted grammar (as today) |
| `unavailable` (held, closed, fence, budget, fault) | 503 | **200 shell**: nothing is proven absent and the page shows the typed API answer (as today) |

The earlier statement that the API twin returns 200 for a fault was wrong: the API verdict for `unavailable` is 503; only the HTML shell stays 200.

**Owner-visible consequence of the canonical authority** (already decided by ADR 0237, presented for visibility, not as an option): today's order decides a published-document owner conflict first; the unique index `film_external_id_one_trusted` makes two trusted canonical owners of one TMDB number impossible, so the document-era `409` for two programme records linking one number is a property of the documents. It becomes an owner-visible data-health observation of the programme records and no longer an HTTP status. **S6 proves the rest with a fixture table of the old order against the new verdicts and lists every divergence for the reviewer.**

### 6. Typed negative and fault semantics

- Absence is reported only by the owning domain (INV-5): `absent` comes from a complete identity read, never from a bounded scan. An empty page with `next` is `present`, not empty.
- `partial`, `conflict`, `unavailable`, `unverified` and `title_conflict` are preserved in the item and the envelope. A held, closed or moved authority is a typed `503` or `409`, never an empty list.
- No external call and no write on any path (INV-3). The search never triggers admission, enrichment or repair; a Film found only in a source domain is not a result.

### 7. Reads that stay distinct

| Read | Contract |
| --- | --- |
| list/search item | `film.id`, display title and its typed state, matched kind (from `src_mask`), original title, year, poster reference, permalink, optional membership, typed per-facet capability. No credits, no history |
| detail | decision 5 sections, individually typed |
| history | [AIR-651](https://trello.com/c/qOmC8529) scope, linked from detail |
| Admin read model | Admin free-text and id search use this contract; its queues, health and limbo keep their pinned programme snapshot until their own card (audit F9; no duplicate of [AIR-623](https://trello.com/c/ogwMreGD)) |
| independent enrichment fields | read through their own domain seams with their own typed states; a missing field never hides the Film |

### 8. Writer coverage, activation and delivery graph (no card is created, no SQL number reserved)

**Writer inventory at `2c5a063`** (the activation gate is over these, not over AIR-775):

| Concern | Writers |
| --- | --- |
| Film creation, `original_title`, `film_alias` | `src/film-admission.js` (three insert sites), `src/canonical-film-writers.js`, `src/canonical-mutations.js` (`mutateFilm`), `src/canonical-repository.js` |
| Effective title projection | `src/film-localization-projection.js`, `src/film-localization-reconciler.js`, and the writers that call the projection-aware write (`canonical-film-writers.js`, `canonical-metadata-sync-producer.js`) |
| Merge | `mergeFilms` (`canonical-mutations.js`), `retireFilm` (`canonical-repository.js`) |
| Owner title authority | `src/owner-review-d1.js` (whole-set replace), covered through the extended reconciler (decision 3) |

**Activation gate for the read route (S5 on) and for any consumer.** All of the following, each provable:

1. the schema is applied and every writer in the inventory issues the term statements through the one builder, enforced by a **writer-inventory test**: any statement that writes `film`, `film_alias`, the localization projection or a merge outside the builder fails CI unless it is on an explicit exemption list with a reason;
2. the historical backfill ran through the extended reconciler and its **dry-run parity report shows zero differences**;
3. legacy writers are either on the builder or retired; a legacy writer that remains and is not on the builder blocks activation;
4. for any consumer that will emit `/film/<film.id>`: the compatible route (S6) is deployed first.

Schema apply, backfill apply, route activation and each cutover are separate owner-authorized production steps (L2/L3). An Accepted ADR authorizes offline and dark implementation of S1 to S3, S5 to S9; it authorizes none of them in production.

**AIR-775 is a parallel interface, not a prerequisite.** Its admission commit becomes one more caller of the builder when it is delivered (ADR 0241 is Proposed). Until then the existing admission writers in `film-admission.js` call the builder directly (S3), so production completeness never depends on AIR-775. S3 does not wait for AIR-775 and AIR-775 does not wait for S3.

```mermaid
flowchart TD
    s1["S1 shared normalization module and conformance fixture"]
    s2["S2 inert term schema, own migration, offline proof"]
    s3["S3 builder in every inventory writer, merge keeps source names, writer-inventory test"]
    s3b["S3b extend the existing localization reconciler: term rewrite and dry-run parity report"]
    s4["S4 backfill apply (L2 or L3 gated) until parity report is zero"]
    s5["S5 search route and displayTitles, dark, D1 measurement of W"]
    gate{"activation gate: inventory test green, parity zero, legacy writers covered"}
    s6["S6 compatible film.id route and verdict-based status with parity table"]
    s7["S7 Main all-Films search UI"]
    s8["S8 Admin search and detail by film.id"]
    s9["S9 title consumers: programme, Events, Started, Ratings bridge (own cards)"]
    rf["Russian-first title card (resolveLocalization automatic tier)"]
    s10["S10 retirement of private normalizers, snapshot search, document-based status"]
    adm["AIR-775 admission commit (parallel; calls the builder when delivered)"]
    s1 --> s2 --> s3 --> s3b --> s4 --> gate
    s1 --> s5
    s5 --> gate
    gate --> s7
    gate --> s8
    s5 --> s6
    s6 -->|"route exists before any link is emitted"| s7
    s6 --> s8
    s6 --> s9
    s5 --> s9
    rf -.->|"product acceptance of S7"| s7
    s7 --> s10
    s8 --> s10
    s9 --> s10
    s6 --> s10
    adm -.->|"another builder caller, not a gate"| s3
```

The graph is proportional: S3 and S3b are separate because the first changes many writers and the second one reconciler; S1 to S3 and S5 to S6 can run in parallel where the arrows allow.

### 9. Consumers and retirement

| Replaced or changed path | Disposition | Exit condition and proof |
| --- | --- | --- |
| Four private normalizers | Retire into one module | One module; the product fold fixture passes in Worker, browser and Admin; no other fold found by code search |
| Main grid as the only catalog search | Add the all-Films search through the contract; the programme browsing grid and its filters stay | A non-member, no-show, no-rating Film is found from Main (S7); Finds and Watchlist semantics unchanged |
| Admin in-memory `AdminQuery.searchFilms` for free-text and id search | Migrate; queues keep the snapshot | Admin and Main find the same Films for one fixture (S8) |
| Private title computations (programme presentation reading provisional rows only, `PAGE_FILM_SQL`, `adminFilmRecord`, `ratingsFilmLabels`, `catalogStartedFilm`, Finds display value) | Migrate to `displayTitles` | Per consumer card: one fixture, every consumer shows the same title and the same `title_conflict` state. The Events consumer is AIR-774 and AIR-721 |
| `filmDocumentStatus` member-first order and the whole-document `memberTmdbOwners` map | Retire after S6 parity | No status path reads a published document |
| Client `resolveFilm` mirror of the server order | Simplify to the verdict tables | One verdict table, tested in both |
| F3 `catalogAvailable` projection, `catalogLidTmdb`, `findsTitleSuppressor`, `catalogBridgeIds` | Not changed; they serve Finds suppression and the lid bridge. Point-read cost fixes are independent atomic items | Out of this record |
| F4 and F8 whole-document loads | Out of scope (held AIR-649 consumer migration, or separate read-cost items) | Not revived here |

### 10. Acceptance matrix

Each row is proved by tests on the real schema in the slice named; production claims need a bounded observation or a natural run.

| Scenario | Proof (slice) |
| --- | --- |
| Rated-only, no-membership/no-show/no-rating/no-prediction and Watchlist Films are all found, once each | Fixture over `film` (S5) |
| One Film with a Letterboxd id, a TMDB id, aliases and an original title is found by each; one result; match kind correct | Fixture (S5) |
| **Skewed traversal:** matches far above `W`, duplicate aliases of one Film, cross-tier matches, a 1 % filter, many pages; concatenated pages equal the brute-force oracle in order; intermediate empty pages carry `next`; `next` is absent only at exhaustion | The fixture of the evidence note, reproduced as a test (S5) |
| Plan: every probe uses the by-film covering index; the candidate read is a keyset range of the term index | `EXPLAIN QUERY PLAN` assertion (S5) |
| Raw rows visited per request do not exceed the stated multiple of `W`, independent of the collection size | Counter assertion at 1 000 and 20 000 Films (S5) |
| Live pagination: unchanged data gives exactly-once complete order; concurrent mutation deviates only for mutated Films | Both tests (S5) |
| AND across names: a query whose tokens fall in a title and an alias matches; a query whose tokens fall in different Films does not | Semantic test (S5) |
| Title: owner apply, revoke and conflict; reviewed and automatic; `title_conflict` is not `title_missing` and never falls back; displayed title is current while the projection is stale; `index_lag` counted at hydration | Resolver fixture (S5, S3b) |
| Merge: different source and survivor titles; both merge writers keep source names as alias facts; old title, old alias and old id find the survivor; a full rebuild from authority reproduces the same results | Merge and rebuild test for `mergeFilms` and `retireFilm` (S3, S3b) |
| Writer coverage: no writer of `film`, `film_alias`, the projection or a merge bypasses the builder | Writer-inventory test (S3) |
| Backfill proof: the extended reconciler's dry-run parity report is zero before activation | Report (S4) |
| Typed input translation: each accepted spelling, a slug never treated as a Letterboxd id, a bare word never guessed as an id | Pure translation test (S5) |
| Id verdicts and statuses: API and HTML tables, malformed ids, `unavailable` 503 versus HTML 200; conflict returns a reason code and no competing ids | Verdict table (S5, S6) |
| Pending admission and Discovery observation are not results and have no permalink | Negative test (S5, S6) |
| Existing bookmarks and `return` links to `tmdb_<n>` and Letterboxd ids keep working; no consumer emits `film:` links before S6 | Route and link tests (S6) |
| Main, Admin and the permalink agree on title, aliases and conflict state for one fixture | Parity fixture (S7 to S9) |
| No external call, no GET write, route registered in the audit with no baseline entry | `tests/get-write-audit.mjs` (S5) |
| Facets keyed by a domain not yet on `film.id` report `unavailable` | Capability test (S5) |
| Old consumers: Finds, Watchlist, `catalogAvailable` bridge and suppression behave as before | Existing suites stay green (all slices) |
| Retirement: no second normalizer, no snapshot-based free-text search, no document-based status | Reader and writer inventory with zero hits (S10) |

### 11. Cross-ADR clause dispositions

| Record and clause | Disposition |
| --- | --- |
| ADR 0237 decision 7 and INV-10, INV-14 | Realized and detailed here; no change |
| ADR 0216 (aggregate, typed vocabulary, budgets), "computed per request" | Retain; the aggregate is optional composition |
| ADR 0216 decision 5 `personal` and `predictions`, decision 6b | Not touched; facets that need them report `unavailable` until the domain ADRs amend them |
| ADR 0217 decision 3, ADR 0241 (admission) | Retain; search reads committed Films only |
| ADR 0218 decision 3 (effective localization projection, stage 4 reconciler) | Retain; the reconciler is extended (decision 3), no new reconciler |
| ADR 0224 | Retain; the Russian-first seam is `resolveLocalization`'s automatic tier (decision 2) |
| ADR 0203, 0186 (membership) | Retain; membership is a filter by `film.id` |
| ADR 0107 and the read-side-effect baseline | Retain; no baseline entry |
| ADR 0230 and the Events stream | Not touched |
| AIR-387 permalink contract (docs, not an ADR) | Extended additively: `film:<id>` route and canonical link; `tmdb_<n>` and Letterboxd routes unchanged |

No Accepted ADR is amended or superseded. The changes to `mergeFilms` and `retireFilm` add alias facts and change no existing merge guard, receipt or fence.

### 12. What is not decided here

- No schema, migration number, flag, Scheduled Task, backfill, apply, cutover or production read.
- No UI design (S7, S8 own it with Visual QA); no alphabetical whole-catalog sort.
- Facet contracts for availability, personal and prediction fields (they follow their domain ADRs).
- The work-bound value `W` and the term table's physical names (measured and fixed in S2 and S5).
- Whether competing ids are ever exposed in a conflict item (owner-only Admin detail, separate typed extension).
- The people and plot search scopes of the Main grid: they stay client-side over the programme grid until Person search and a plot index have their own decision.

## Owner choices (one at a time)

**C1. Matching, ordering and browse scope (product-visible limits).**

| Sub-choice | Recommended | Alternatives and consequence |
| --- | --- | --- |
| **C1.1 Matching** | **A: token prefix.** Exact name, name prefix, every token a prefix of a token of that Film. `кар` finds `Каратэ-пацан`; `рат` does not find `Каратэ` | **B: normalized substring** via trigram term rows over the same normalized names: about `(length - 2)` rows per name, an estimated 35 to 50 rows per Film (four to five times A, **not measured**), queries shorter than three characters not served by it, and the same pre-normalization that FTS5 or a trigram tokenizer would also need (D1 FTS5 support is not verified). It stays fully indexed and uses the same traversal, cursor and tiers. **C: A plus B** only if the owner wants both. B is a legitimate, costlier choice if mid-word matching matters; measuring production is not needed to decide |
| **C1.2 Ordering and browse** | **A: (tier, matched name or first token alphabetically, `film_id`); one sort; no whole-catalog alphabetical-by-title sort; empty `q` only with a filter** | **B:** add a title sort key to the index key (rewrites every term row when a title changes and loses prefix-range order for mixed matches) |
| **C1.3 Token semantics** | **A: AND across the names of one Film** (as the grid does today) | **B:** all tokens within one name (stricter; needs a name id on token rows) |
| **C1.4 Work bound** | **`W` is a per-request cost bound only; it never limits depth or completeness**; no minimum token length; no total count | Any minimum token length or hard result cap would be a product compromise and is not assumed |

**C2. Which link is canonical.** **C2-A (recommended):** the canonical link of every Film is its permanent `film.id`; `tmdb_<n>` and Letterboxd ids remain backward-compatible routes, all existing bookmarks and `return` links keep working, and consumers switch to the canonical link after the route exists. **C2-B:** keep emitting `tmdb_<n>` where a trusted TMDB claim exists and use `film.id` only otherwise; no emitted-link change, but the preferred link then depends on an external claim that can be revoked or newly acquired, while the invariant is the permanent `film.id`.

## Alternatives considered

- **A. Derived normalized term index in D1 with an index-order resumable traversal (selected).** Indexed, complete, rebuildable, no second authority; costs about 10 rows per Film, a builder in every inventory writer and an extension of one existing reconciler.
- **B. FTS5 virtual table.** Rejected as the default: it needs the same pre-normalization (the fixture showed `ёжик` not matching `ежик`), adds shadow tables and a tokenizer contract whose D1 limits are not verified here, and offers ranking this record does not need. Reopened only if S1 or S2 conformance shows a measured benefit; the query classes, cursor and acceptance matrix do not change.
- **C. A capped term-range read, de-duplicated and ordered in the Worker.** Rejected by the design review and by the fixture: a limit on raw term rows before the distinct-Film and best-rank step can omit or starve results; the resumable index-order traversal replaces it.
- **D. Globally ordered by effective title across all matches.** Rejected as the default: the order cannot be an index order for a term range, so it needs either a scan or a title key rewritten in every term row (C1.2-B).
- **E. Snapshot-pinned pagination.** Not built by default: a snapshot of a live index has a storage and invalidation cost; honest live keyset semantics are stated instead.
- **F. Another projection over the aggregate or the programme document, or a shared aggregate as the search source.** Rejected: it repeats the cause and keeps the whole-document reads (ADR 0237 makes the aggregate optional).
- **G. Do nothing.** Rejected: the product requirement and ADR 0237 decision 7 are not met.

## Consequences

One contract makes Main and Admin agree by construction, makes every Film reachable, and retires four normalizers, six private title computations and the document-based status. Cost: a derived table of about 10 rows per Film; a builder in every inventory writer with a writer-inventory test; two merge writers that now preserve source names; one existing reconciler extended with a term rewrite and a parity report; a deliberate loss of mid-word matching and of an alphabetical whole-catalog sort in the first version (C1); a transitional freshness boundary for owner-only title changes; a status behavior change for a document-era `409`; and a new canonical link (C2). Risks: titles are skewed, so the work bound `W` and the per-request statement counts must be measured on D1; facets stay `unavailable` until their domains are keyed by `film.id`, so the first Main experience is title and id search plus membership; the Russian-first outcome depends on the localization card; the index must never become a second identity authority, which is why it holds no id and decides nothing.

## Recovery and migration boundary

This record is documentation only; reverting it changes no data. The derived table is droppable and rebuildable from authority; dropping it makes the new search route answer `unavailable` while the existing grids are untouched. Code rollback never reverts D1, R2, markers, Access or schedules. The schema apply, the backfill, route activation and every consumer cutover are separate owner-authorized production operations; an Accepted ADR authorizes none of them.

## Evidence

- **Original decision:** [AIR-654](https://trello.com/c/ikRazN31) owner disposition of 5 December 2026 (restart, Freeze lifted, new scope); owner design review of PR 1250 (HOLD at `c81656a`).
- **Implementation:** none.
- **Dated verification:** [traversal, oracle and query plan fixture](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md) (offline, synthetic, 5 December 2026, 20 000 Films), and the accepted audit (code inspection at `e91c8b8`; consumers and writers re-read at `2c5a063`).
- **Uncertainty:** no D1 measurement; the SQLite `lower()` and FTS5 facts and the plans are from a local SQLite build and are to be re-proved on the D1 runtime in S1 and S5; real title skew and Film count are not read; the trigram row estimate is an estimate; availability, personal and prediction facets depend on undelivered domain contracts; whether a Russian automatic title source exists today is not established; the owner's C1 and C2 answers are open.

## Follow-ups

Atomic cards S1 to S10, S3b and the Russian-first title card are registered at roadmap reconciliation after the owner's decision; this record registers none. Interface to [AIR-775](https://trello.com/c/JrqUlFXd): the builder. Event consumers: AIR-774 and AIR-721. Read-cost items for F3 lookups, F4 and F8 are separate. Documentation to update with the owner's decision: [UI and read models](../architecture/ui-and-read-models.md), [Film/Person lifecycle](../architecture/film-person-lifecycle.md), the [catalog API reference](../reference/api/catalog.md) and the [D1 schema contract](../reference/data/d1-schema.md) at implementation.
