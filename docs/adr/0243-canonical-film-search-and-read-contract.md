# ADR 0243: One canonical Film search and read contract over every admitted Film, with a derived normalized term index, an index-order resumable traversal and a verdict-based permalink

**Status:** Accepted  
**Original decision date:** 2026-12-05 (Product Owner, option A: Accepted, design HEAD `5696965`)  
**Recorded at:** 2026-12-05, from `main` `2c5a063`; revised 2026-12-05 after the design review of PR 1250 (HEAD `c81656a`) and narrowed again after the re-review (HEAD `0efcdbf`) and revised to embody the owner's product selections (HEAD `21eb3b4`)  
**Approval source:** [Product Owner final disposition, option A, Accepted, 5 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1250#issuecomment-7439443538), recorded by the Delivery Controller after the [consolidated design review PASS](https://github.com/vladimino/iptv-watchlist/pull/1250#pullrequestreview-6203552985); the product selections C1.1 to C1.5 and C2 are recorded in the [PR comment](https://github.com/vladimino/iptv-watchlist/pull/1250#issuecomment-7439145365)  
**Amendment:** Accepted 2026-12-14. Approval source: [Controller record of the owner decision](https://trello.com/c/dBmAI1Jw#comment-6b201addc2e7e182d70b38a6)  
**Amendment:** Accepted 2026-12-23 (AIR-1035, the «Недавно изменялись» order). Approval source: [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2080#issuecomment-8011756796)  
**Amendment:** Accepted 2026-12-26 (the Film page address without the `film:` prefix). Approval source: [owner decision](https://trello.com/c/O8EQvdY7#comment-6b30084bd798bd7ef93a22e2)  
**Related work:** [AIR-654](https://trello.com/c/ikRazN31); realizes decision 7 and INV-1, INV-3, INV-4, INV-5, INV-10, INV-12, INV-14 of [ADR 0237](0237-d1-native-target-architecture.md) (Accepted); inputs: the [accepted AIR-749 audit](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md) (sections 4.4, 5, F3 to F9) and the [traversal and query plan fixture](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md); parallel design, interface only and not an activation condition: [AIR-775](https://trello.com/c/JrqUlFXd) (Proposed ADR 0241, one Film admission); held consumer migrations that this record neither revives nor waits for: [AIR-649](https://trello.com/c/AmxRHJOS), [AIR-651](https://trello.com/c/qOmC8529); independent: [AIR-623](https://trello.com/c/ogwMreGD), AIR-774 and AIR-721 (Event consumers)  
**Supersedes:** None. It amends no Accepted record (decision 11).  
**Superseded by:** None  
**Amended by:** [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) (Accepted 2026-12-23; [owner decision](https://github.com/vladimino/iptv-watchlist/pull/1932#issuecomment-7973116129)): Admin queues, health and limb stop keeping the pinned snapshot and read the owning D1 facts live, once the corresponding slice switches.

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

### Revision after the Coordinator's design review

The review held the first version on five contract defects. They are corrected here and the fixture was extended to prove the central one: (1) a capped term-range read could omit eligible results and starve later ones; the traversal is now **resumable in index order** with an honest work bound and is proved against a brute-force oracle on a skewed fixture; (2) the pagination guarantee is stated honestly as live keyset semantics; (3) the title contract reuses the canonical title responsibility and separates authority, projection and freshness; (4) merge preserves source names as alias facts in **both** merge writers; (5) activation is gated on writer coverage and route readiness, not on AIR-775. Owner choice C3 was withdrawn (canonical identity authority is already decided by ADR 0237) and C2 was reframed.

The re-review accepted those designs and left one residual defect, closed in this revision: **the title and index lifecycle**. The first revision relied on the existing localization reconciler to bring owner-only title changes into the index, but that reconciler is a bounded, explicitly authorized operation, not a recurring pass, and its planner returns `noop` when the localization projection already matches, so it can neither guarantee a pass after a new owner change nor repair a missing term of an otherwise healthy Film. Decision 3 now puts the term maintenance in the actual owner and title mutation paths and makes an index-only mismatch a valid, fenced reconcile outcome. The re-review's contract cleanups (raw budget versus probes, browse driver, verified substring, slug lookup, per-item status versus envelope, wording) are applied in decisions 2 to 5, 9 and the owner choices.

The owner then selected the product contract (comment of 5 December 2026): **true normalized substring** matching (prefix below three characters), **browse of the whole catalog** without text or filter, **relevance by default with optional alphabetical order** by canonical display title, an **extensible domain sort contract**, **all query tokens within one name**, and the **permanent `film.id` canonical link with mandatory compatibility of every existing TMDB and Letterboxd link**. This revision makes those the contract (decisions 3 to 5, 8, 10) and keeps every earlier title, writer-coverage, fence, repair and activation invariant.

### Concept Review outcome

| Candidate fork | Disposition |
| --- | --- |
| Search all admitted Films, one result per `film.id`; canonical Russian-first title; indexed bounded contract | Decided (ADR 0237 decision 7; owner direction 2 and 5 December 2026). Not asked again |
| Projection versus direct indexes | Not a free choice: a stored normalized key is necessary whatever structure holds it (fixture section 2). Engineering decision, justified in decision 3 |
| Canonical identity authority for status | Decided by ADR 0237; the programme-document status order is a transitional path to retire, not an option |
| Matching semantics, ordering, browse scope | Product-visible: **owner selections C1** (recorded, decisions 3 and 4) |
| Permalink shape | Product-visible: **owner selection C2** (recorded, decision 5) |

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
| Title projection | the effective `film_dimension` `localization` row (ADR 0218 decision 3), the output of `resolveLocalization` at the time it was last written | the projection-aware writer in the same batch as source writes; the existing bounded reconciler (ADR 0218 stage 4) for historical staleness only |
| Search index | derived terms (decision 3), computed from authority (the authoritative title resolution, not only the stored projection) | the writer of each authority input, in the same fenced batch (decision 3) |

- **`displayTitles(filmIds[])` reuses the canonical title responsibility** (`resolved()`): it reads the owner evidence with its authority proof and calls `resolveLocalization`, for at most 200 ids per call with the chunking of `readFilms`. It therefore returns the **current** title for every displayed Film even when the projection or the index is stale. Its typed result is: `{value, tier, source}` for a resolved title; **`title_conflict`** (owner values disagree, `ownerConflict` candidates kept, no value, **no fallback to a lower tier**); and **`title_missing`** (tier `none`) only when no tier has a value. A `title_conflict` item is still searchable by its other names and carries the typed conflict so the consumer shows it as a conflict. Only `title_missing` may display `film.original_title` as an explicitly labelled fallback; a `film:` id is a last visible label and is never searched as a title.
- **The Russian-first outcome and its policy seam.** The accepted product outcome is a canonical Russian-first display title with fallback (AGENTS.md, ADR 0237 INV-10). The single seam that decides it is the **automatic tier of `resolveLocalization`**: its fixed `AUTOMATIC_SOURCE_ORDER` (`letterboxd`, `tmdb`, `wikidata`, `epg`, `discovery`) and its candidate inputs carry no language, and ADR 0224 left title localization unchanged. Whether a recorded Russian-language source value exists today is not established by this record. The contract here is that every consumer, the index and Admin read the output of that one function; the Russian-first selection is a requirement on that function and its source provenance, delivered by one atomic localization card (no unrelated localization redesign). **That card is a prerequisite of the product acceptance of the Main search UI (S7), not of S1 to S6**: the search is correct for whatever the canonical title is, and the Russian-first outcome improves it without a contract change.

### 3. The derived term index (justified bounded projection, ADR 0237 decision 5)

**Why a stored key.** A normalized key cannot be derived in SQL (`lower()` is ASCII-only) and an FTS5 table does not reproduce the product fold by itself (fixture section 2). Computing it on read means scanning every title, which INV-14 forbids. That is the necessity proof required by compute-first.

**Shape (conceptual).** One derived term table keyed by `(kind, term, film_id, name_id)`, clustered by that key, with a `src_mask` (title projection, original title, alias) and a second covering index by `(film_id, kind, name_id)`, plus one **sort row** per Film `(sort_key, film_id)`. `name_id` is the ordinal of a distinct normalized name inside its Film: it keeps the **name-level association** that same-name matching needs. The rows of one Film, **including its sort row**, are always replaced as a unit and belong to the same writer, fence, repair and parity contract as the term rows.

- a `name` row per distinct normalized full name of the Film (authoritative display title, `original_title`, every alias), the text the verification step reads;
- a `gram` row per distinct normalized trigram of each name, carrying that name's `name_id` (the candidate index for substring matching; a trigram index alone yields false positives, so a candidate is always verified against the full normalized name);
- a `token` row per distinct normalized word of each name (the candidate index for queries whose every token is shorter than three characters, which are matched as word prefixes);
- one sort row per Film: the normalized authoritative display title (the key of the alphabetical order; a Film without any title sorts last under a fixed rule and ties break by `film_id`).

`src_mask` is how **match provenance** is recovered: the row that positions a result tells which of title, original or alias produced it. The index decides no identity and holds no external identity claim (it holds `film_id` only as a pointer to the canonical Film): supported ids resolve through `film_external_id` and `film_redirect` (decision 4).

**One title and index consistency contract.** The index is derived from title authority. The term rows and the sort row of a Film are a pure function of its authoritative name set: the **authoritative display title** (the output of the canonical title resolution over owner evidence and sources, never read back from the projection alone), `film.original_title` and every `film_alias` fact. The contract is that **every path that changes any input of that function rewrites the Film's terms in the same fenced batch**, and that nothing in ordinary runtime depends on a reconciliation pass for freshness:

| Input change | Who rewrites the terms | Freshness |
| --- | --- | --- |
| New Film, `original_title`, alias write | The admission and canonical writers, through the one exported term builder, in the write batch | Searchable when the batch commits |
| Automatic or reviewed title source written through the projection-aware writer | The same batch as the projection row | Searchable when the batch commits |
| **Owner title apply, revoke or conflict** (`owner-review-d1.js`, which replaces the whole owner set and, per ADR 0218, does not rewrite the projection) | **The owner write path itself.** Before the batch, the authoritative title of each affected Film is resolved with the new owner evidence (the same `resolved()` responsibility, owner evidence read with its authority proof); the batch carries the Film's replacement term statements under the existing generation and expected-state fences, so a concurrent change rolls the whole batch back. The exact interface (the owner write gains a term step and may also refresh the projection row) is agreed with the owner-review and localization-projection owners; this record fixes only the contract | Searchable when the owner write commits. No pass, no queue, no Scheduled Task |
| Owner conflict | The conflicting owner values are **not** indexed as a title; the owner-sourced title terms of the Film are removed in the same batch; the Film stays findable by its other names and its stored conflict is shown as `title_conflict` | Same batch |
| Film merge | See below; the survivor's term rows **and sort row** are recomputed and the source's rows removed in the merge batch | Searchable when the merge batch commits |

**The owner write path is an activation gate, not a transitional exception.** No transitional "after the reconciler pass" boundary is accepted for owner changes. If the owner write cannot be made term-aware before activation, activation of the read route waits (decision 8); it is not covered by a manual reconciliation per owner edit, which is never a permanent product behavior.

**The reconciler serves backfill and repair, as one fenced outcome, and adds no queue.** The existing bounded localization reconciler (dry-run, per-run cap, own receipt kind, fenced pre-image restore) is extended so that **an index-only mismatch is a valid reconcile outcome in its own right**: the planner compares the expected terms of each examined Film (computed from authority) with the stored terms **independently of whether the localization projection changes**, so a Film whose projection matches but whose terms are missing or stale is planned and applied, with the same intent, receipt, readback and recovery as a projection change (a term-only repair has its own pre-image of the Film's term rows). A `noop` means the projection, the term rows and the sort row all match. It also produces a **parity report** over all admitted Films. This is the historical backfill and the repair tool; it is a production write that needs its own L2 contract or L3 owner GO, which this record does not grant. It is bounded and checkpointed and is **not** a recurring pass this record relies on.

**Stale-hit handling is explicit.** A result carries the matched kind from `src_mask` and the matched term. At hydration the page is rendered from the authoritative title and names. If the matched term is not among the Film's current normalized names (a stale term row), the item is returned as `matchedStale: true` with the matched text shown as a matched former name, counted in an `indexLag` envelope counter, and never dropped silently or shown as a normal match. A **missing** term (a Film that should match but has no row) cannot be seen by a read; it is found only by the parity report, which is why activation requires a complete parity report (decision 8) and why every writer of the inventory must maintain terms.

**Merge is lossless in both merge writers and keeps the authoritative source title.** `mergeFilms` and `retireFilm` (the `applyLink` path) each gain, before the source rows are deleted, statements that preserve as **authoritative `film_alias` facts of the survivor** (kind `merged_title`, with provenance: source film id, merge time, which name): the source's `original_title`, and the source's **authoritative display title resolved at merge time** from owner evidence and sources, not the possibly stale projection row, so a merge during projection lag loses nothing. If the source has an unresolved owner conflict, the conflicting owner candidates are preserved as aliases of kind `merged_owner_candidate`; none is elected as a display title and the conflict semantics are preserved. The terms are then derived from alias facts like any other name; **a rebuild from authority reproduces the same results**, and an old title, an old alias and an old id (through `film_redirect`) find the survivor. If the owner prefers not to keep merged titles searchable, the product contract is narrowed with owner approval instead; absent that, this is the contract.

**Retirement of the index.** It is derived, droppable and rebuildable from `film`, `film_alias` and the title resolution; no second authority and no R2 copy. Cost: about 42 rows per Film in the substring fixture (evidence section 10), so roughly 600 000 rows at the historical 13 600 to 14 000 Films, about four times the previous prefix-only design; index writes count in `rows_written`, a recorded measurement and not a GO/NO-GO threshold under the Workers Paid baseline (AGENTS.md); re-measure with real titles in S2. The same-Film unit replacement (delete the Film's rows, insert the new set) is the maintenance primitive of every writer.

### 4. Queries, ranking, complete traversal and pagination

**Request.** `q` (at most 200 characters, at most 8 tokens after normalization), optional filters, `limit` (1 to 50, default 25) and an opaque `cursor`. The route is owner-Access protected and writes nothing (registered in `tests/get-write-audit.mjs` with no baseline entry, ADR 0107).

**Input translation (pure, no lookup).** Before any read, the query is classified by a pure function, so the classes below never depend on an external call:

| Typed input | Becomes |
| --- | --- |
| `tmdb_<n>`, `tmdb:<n>` (`n` a positive integer of at most 12 digits) | a TMDB movie id candidate |
| a bare positive integer | a TMDB movie id candidate **and** a title query for the same text; the identity hit is returned first (tier 0) and the same Film is **excluded from the title pages** by comparing `film_id` with the hit carried in the cursor, so no Film appears twice across pages; an identity verdict that is `conflict`, `unverified`, `retired` or `unavailable` is returned as a typed item in the envelope and **never silently fails** the title results |
| `film:<id>` (the `FILM` grammar of `parseTypedFilmId`) | a canonical id candidate |
| `lid:<code>` or `boxd.it/<code>` (`code` matching the existing Letterboxd id grammar) | a Letterboxd id candidate |
| `letterboxd.com/film/<slug>/` | the slug is **not** a Letterboxd id and is **not** an input the existing resolver accepts. It is an **untrusted external-id claim**: the search performs one indexed exact lookup of `film_external_id` by scheme `letterboxd_slug` and value (the existing primary access path of that table) and returns a typed `unverified` item per owning Film, never forwarding the slug to `resolveFilmIdentity` and never presenting it as a verified id |
| any other text, including a bare word that happens to fit the Letterboxd id grammar | a title query only. A bare Letterboxd id is accepted in the **route** (as today), never guessed in free text |

Id candidates go through the existing typed identity read (`resolveFilmIdentity`): no new alias resolution and no anti-join over legacy keys. A verified hit has tier 0.

**Query modes and orders.** The owner selected the modes below. One result per `film.id` holds in every mode.

| Request | Default order | Optional orders |
| --- | --- | --- |
| Title query `q` | **Relevance** (below) | alphabetical by canonical display title; a domain sort |
| No `q`, no filter (browse the whole catalog) | **Alphabetical** by canonical display title (relevance is meaningless without text) | a domain sort |
| No `q`, filters | alphabetical, as above | a domain sort |

A filter narrows the selected collection; it never defines what may be browsed. There is **no mandatory filter, no minimum query length and no hard total-result cap**. Ties are always broken by `film_id`, so every order is total and deterministic.

**Matching: true normalized substring, all tokens within one name.** The query is normalized and split into at most eight tokens. A **name matches** when **every token** matches **that one name** (the canonical title, the original title or one alias; tokens never combine across names): a token of three or more characters must occur in the normalized name as a substring; a token shorter than three characters must be the prefix of a word of that name. Matching is **always verified against the full normalized name** read from the `name` row (never trusted from trigram candidates).

**Relevance order (title query).** A Film's *best match* is the earliest of: **1** a name equal to the whole normalized query; **2** a name that starts with it; **3** a name that matches (substring or word-prefix tokens). Results are ordered by `(tier, matched name, film_id)` for tiers 1 and 2 (exact name rows, then name prefix rows in term order) and `(driver position, film_id)` for tier 3, where the driver is the candidate index below. Tier 3 order is deterministic, not alphabetical; the alphabetical option is how the owner sorts matches by title. Each tier is read as a keyset range of one index, in order, so the traversal is **exhaustive and resumable**.

**Candidate drivers.**

| Mode and tier | Driver (keyset range of one index) | Per-candidate work |
| --- | --- | --- |
| Relevance, tiers 1 and 2 | `name` rows: exact term, then term prefix | probes on the by-film index: no earlier tier for that Film, no earlier name of the same Film |
| Relevance, tier 3, a token of three or more characters | `gram` rows of one trigram of the query (chosen at the first request, recorded in the cursor so every page uses the same driver) in `(film_id, name_id)` order | verify every token against that name's text; not tier 1 or 2 for that Film; no earlier verified name of the same Film for that trigram |
| Relevance, tier 3, every token shorter than three characters | `token` rows by prefix of the first token in `(term, film_id, name_id)` order | verify every token as a word prefix; not tier 1 or 2; no earlier verified row of the Film |
| Alphabetical, with or without `q` | the **sort rows** in `(sort_key, film_id)` order, which is already the requested global order | with `q`: the Film has a name matching all tokens (probe over its `name` rows); with filters: each filter as a per-row probe |
| Domain sort | the owning domain's index on the sorted value (decision 4, domain sorts) | as above |

The probes are covering-index range reads restricted to one Film's few rows; the SQL pins the by-film index (`INDEXED BY`) where the planner would otherwise scan a term range, and S5 asserts the plans.

**Alphabetical and domain orders are complete, never truncated before ordering.** The result is the complete selected set in the requested global order. The only prohibited plan is **truncating candidates before ordering** (sorting a capped subset). Two plans are allowed and may be mixed per query:

- a **keyset walk of a driver that is already in the requested order** (the sort rows or the domain index) with per-row verification: a correctness fallback, and the reasonable plan for browsing and for a dense query;
- a **bounded complete candidate set**: when the indexed candidates (trigram postings, a domain or filter index) are demonstrably complete and bounded, they are verified and **globally sorted**, and the pages are keyset ranges of that order.

**The walk is not the unconditional path for a selective query.** The evidence fixture shows why: 201 requests for a 40-result alphabetical query at W=100 and 275 empty intermediate relevance pages are a request storm, and **the complete resumable traversal is a correctness fallback, not an acceptable default product cost**. In keeping with ADR 0237 INV-14, **S5 selects the indexed driver by the actual access pattern and selectivity**, including selective text, filters and domain facts, not only the whole-catalog sort driver, and it must **prove global ordering and full deduplicated coverage against the oracle** and **measure end-to-end logical page work, including empty continuations, statement and row counts and latency, on D1**. Different plans need not share page boundaries or empty continuations: the requirement is **the identical full ordered result sequence** and **a valid cursor within each traversal**. This record adds no hard latency gate, result cap, queue or materialization, and the request storm is never transferred to the client.

**Domain sorts: an extensible contract.** A sort over a domain value (predicted rating, own rating, year, availability) is declared by its **owning domain** with: the value and its direction; an index of the domain keyed by value and `film_id` (the driver); the rule for Films without a value (they follow all valued Films, in `film_id` order, behind an explicit phase marker in the cursor, so every Film appears once and no Film is hidden by missing ratings coverage); and the capability state. Until the domain relates its facts to `film.id` and provides that index, the sort reports `unavailable` (typed, never approximated). **Basic search never waits for any domain**: relevance and alphabetical need only the Film tables. Delivery of each domain sort is its own card with its domain's prerequisites.

**Sort key and display consistency.** The sort key of a Film is the normalized form of the title the page displays: the authoritative display title; when the title is `title_missing` the key is the normalized `film.original_title` (the same explicitly labelled fallback as the display, decision 2); a `title_conflict` Film keeps its typed conflict, is placed by its fallback key and is shown as a conflict, never as a resolved title. A Film with no name at all sorts last by `film_id`.

**Unavailable filters and sorts never broaden the result.** A request that names a filter or a sort whose capability is `unavailable` returns the typed `unavailable` capability for that facet and **does not** silently drop the filter or fall back to another order; the envelope states which facet was refused.

**Exact identity handling is separate from the order.** An explicit typed id verdict (decision 4, input translation) is returned as its own typed item ahead of the sorted results and is never reordered by the requested sort or removed by a filter; the same Film is excluded from the sorted pages by the `film_id` carried in the cursor.

**One result per Film in every mode.** Relevance emits a candidate only if it is its Film's best row (probes as above); alphabetical and domain sorts have exactly one sort row per Film (plus the missing-value phase), so a Film cannot repeat.

**Continuation and exhaustion contract.**

- A request visits candidate driver rows in driver order until it has `limit` results or a **raw candidate budget** `W` of driver rows is spent (a provisional engineering default, set from a D1 measurement in S5). `W` bounds only the candidate rows read from the driver. The **per-candidate probes** and the **hydration reads** (chunked by id, as `readFilms`) are counted separately and are not folded into `W`; S5 proves a proportional bound for the real selected query classes. The fixture observation (evidence section 10) is not a general bound for up to eight tokens, alias fan-out or hydration.
- The response carries `next`, the position of the **last row visited**, not the last row emitted. **`next` is absent if and only if the traversal is exhausted.** A request that hit the bound returns `workBound: true` with whatever it found, possibly **no items**, and a `next`; a client continues. A filtered or selective empty intermediate page is therefore an honest, resumable page, never an undiscoverable tail and never an empty result.
- The bound limits cost per request and never completeness: concatenating all pages returns exactly the Films the oracle returns, in the same order (evidence sections 6 and 10).
- No total count is returned (`total: unknown`), and a title query never claims "no such Film"; only an exact-id verdict can say `absent`.
- **Per-item status is separate from the HTTP envelope.** A search that ran returns HTTP 200 with typed items (an id verdict item may be `absent`, `retired`, `conflict`, `unverified` or `unavailable`); the envelope itself is `400` for an invalid request, `409 stale_cursor`, or `503` only when the search as a whole cannot run (authority held or closed, budget). A mixed result is never turned into an envelope error by one item. The status table in decision 5 applies to the single-Film detail routes and to the per-item verdict, not to the search envelope.

**Filters.**

| Facet | Contract |
| --- | --- |
| Watchlist membership | `watchlist_film` by `film_id` (primary key) as a per-row probe, with negation |
| Availability, rated or watched, has prediction | Typed capability `unavailable` until the domain relates its facts to `film.id` at write (ADR 0237 decisions 2 and 4); never approximated through a title match or an alias bridge. Filters combine, including negations, as per-row probes under the same budget and exhaustion contract |
| Year, runtime, genre | Per-row probe of `film_metadata` by id |
| Browse with no `q` and no filter | A traversal of the sort rows, the whole canonical catalog (excluding redirect sources); an unfiltered browse is always valid |

**Pagination semantics (live keyset, no snapshot).**

- **Data unchanged between requests:** every Film that matches appears exactly once, in order, and none is skipped.
- **Data changing between requests:** the position is a key, not a snapshot. A Film whose own best match (its tier or matched name), sort key (title or domain value) or a filter fact moves from after the cursor to before it is **missed**; one that moves from before to after is **repeated**; **a Film whose terms and facet values did not change is never missed or repeated** (tested: evidence section 8, 937 concurrent mutations, zero deviations among unchanged Films). Clients de-duplicate by `film.id`. No snapshot infrastructure is built to promise more than a live system can keep. If the owner wants a stronger guarantee for a given surface, that is a separate trade-off (a pinned snapshot has a storage and invalidation cost this record does not take on).
- The cursor encodes the position, **the sort and direction, the chosen driver and phase** (including the domain missing-value phase), the query digest, the filter set and the **relevant authority scope and generation**. A different digest is `400`; an authority that moved is `409 stale_cursor`; a held or closed authority is `503`. These are authority transitions, not a data-stability claim.

```mermaid
flowchart TD
    q["request after pure translation"]
    cls{"request class"}
    idq["id candidate: tmdb, film, lid"]
    slug["letterboxd slug: indexed lookup of the untrusted claim, typed unverified"]
    ident["typed identity read: found, redirected, absent, retired, conflict, unverified, unavailable"]
    rel["title query, relevance: exact name, name prefix, substring with all tokens in one name"]
    alpha["alphabetical or domain order: keyset over the sort rows or the domain index, per-row probes"]
    brw["browse the whole catalog: keyset over the sort rows, filters as probes"]
    scan["traversal of at most W driver rows, probes on the by-film index, verify against the full name"]
    hyd["hydrate page: displayTitles via resolved(), metadata, membership; stale matched term becomes matchedStale"]
    out["page: 200 envelope, typed items, next cursor, workBound, indexLag counter"]
    q --> cls
    cls -->|"typed id"| idq --> ident
    cls -->|"letterboxd slug"| slug --> out
    cls -->|"free text, relevance"| rel --> scan
    cls -->|"free text or browse, alphabetical or domain sort"| alpha --> scan
    cls -->|"empty q"| brw --> scan
    cls -->|"bare integer: both"| idq
    cls -->|"bare integer: both"| rel
    ident -->|"found or redirected: one Film"| hyd
    ident -->|"absent, retired, conflict, unavailable: typed verdict item"| out
    scan --> hyd
    hyd --> out
```

### 5. Detail, permalink and status

- **Detail** is a typed identity read; sections (display, metadata, credits; optional watchlist, availability, personal, predictions, history) are the optional composition of ADR 0216 with its typed vocabulary and budgets. The aggregate stays optional; AIR-649 and AIR-651 keep their held scopes.
- **The canonical link of a Film is its permanent `film.id`** (**owner selection C2**); this is the invariant. `tmdb_<n>` and a Letterboxd id are **backward-compatible external-id routes**: they are accepted forever, resolve to the same page, and every existing bookmark and `return` parameter keeps working. A route handler accepts the `film:<id>` grammar (colon literal or percent-encoded) in addition to its current shapes. **No consumer emits a `/film/<film.id>` link before the compatible route is deployed** (decision 8, S6 before S7 to S9).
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
| Admin read model | Admin free-text and id search use this contract; its queues, health and limb keep their pinned programme snapshot until their own card (audit F9; no duplicate of [AIR-623](https://trello.com/c/ogwMreGD)) |
| independent enrichment fields | read through their own domain seams with their own typed states; a missing field never hides the Film |

### 8. Writer coverage, activation and delivery graph (no card is created, no SQL number reserved)

**Writer inventory at `2c5a063`** (the activation gate is over these, not over AIR-775):

| Concern | Writers |
| --- | --- |
| Film creation, `original_title`, `film_alias` | `src/film-admission.js` (three insert sites), `src/canonical-film-writers.js`, `src/canonical-mutations.js` (`mutateFilm`), `src/canonical-repository.js` |
| Effective title projection | `src/film-localization-projection.js`, `src/film-localization-reconciler.js`, and the writers that call the projection-aware write (`canonical-film-writers.js`, `canonical-metadata-sync-producer.js`) |
| Merge | `mergeFilms` (`canonical-mutations.js`), `retireFilm` (`canonical-repository.js`) |
| Owner title authority | `src/owner-review-d1.js` (whole-set replace): **gains the term step in its own batch** (decision 3); it is an inventory writer like any other |

**Activation gate for the read route (S5 on) and for any consumer.** All of the following, each provable:

1. the schema is applied and every writer in the inventory, **including the owner apply, revoke and conflict path and both merge writers**, issues the term statements through the one builder, enforced by a **writer-inventory test** that is permanent: any statement that writes `film`, `film_alias`, the localization projection, the owner review set or a merge outside the builder fails CI unless it is on an explicit exemption list with a reason. When [AIR-775](https://trello.com/c/JrqUlFXd) replaces the current admission writers, its commit must call the builder or the test fails, so coverage persists across that replacement;
2. the historical backfill and repair ran through the extended reconciler and its **parity report covers all admitted Films with no unresolved or unavailable range and shows zero differences**; a report with a skipped range does not count. A zero report at one moment does not prove later freshness: freshness after activation is carried by item 1, not by repeating the report;
3. legacy writers are either on the builder or retired; a legacy writer that remains and is not on the builder blocks activation;
4. for any consumer that will emit `/film/<film.id>`: the compatible route (S6) is deployed first.

Schema apply, backfill apply, route activation and each cutover are separate owner-authorized production steps (L2/L3). An Accepted ADR authorizes offline and dark implementation of S1 to S3, S5 to S9; it authorizes none of them in production.

**AIR-775 is a parallel interface, not a prerequisite.** Its admission commit becomes one more caller of the builder when it is delivered (ADR 0241 is Proposed). Until then the existing admission writers in `film-admission.js` call the builder directly (S3), so production completeness never depends on AIR-775. S3 does not wait for AIR-775 and AIR-775 does not wait for S3.

```mermaid
flowchart TD
    s1["S1 shared normalization module and conformance fixture"]
    s2["S2 inert term schema with name, gram, token and sort rows, own migration, offline proof"]
    s3["S3 builder in every inventory writer incl. owner-write path, merge keeps authoritative source names, writer-inventory test"]
    s3b["S3b extend the existing reconciler: index-only repair outcome and full parity report"]
    s4["S4 backfill apply (L2 or L3 gated) until parity report is zero"]
    s5["S5 search route: relevance, alphabetical, browse; displayTitles; dark; D1 measurement of W"]
    gate{"activation gate: inventory test green, parity zero, legacy writers covered"}
    s6["S6 film.id route with TMDB, LID, redirect and return compatibility tests, verdict status and parity table"]
    s7["S7 Main all-Films search UI"]
    s8["S8 Admin search and detail by film.id"]
    s9["S9 title consumers: programme, Events, Started, Ratings bridge (own cards)"]
    rf["Russian-first title card (resolveLocalization automatic tier)"]
    dom["domain sort drivers: one card per domain, on that domain readiness"]
    s10["S10 retirement of private normalizers, snapshot search, document-based status"]
    adm["AIR-775 admission commit (parallel; calls the builder when delivered)"]
    s1 --> s2 --> s3 --> s3b --> s4 --> gate
    s1 --> s5
    s2 -->|"schema contract; dark implementation in parallel"| s5
    s5 --> gate
    gate --> s7
    gate --> s8
    s5 --> s6
    s6 -->|"route exists before any link is emitted"| s7
    s6 --> s8
    s6 --> s9
    s5 --> s9
    rf -.->|"product acceptance of S7"| s7
    dom -.->|"each domain sort enables on its own delivery, never blocks S5 to S8"| s7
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
| Three private search normalizers (`normalizeSearch`, `normalizeTitle`, Admin `fold`) | Retire into one module. `findsTitleKey` is a distinct suppression key and is **retained** | One module; the product fold fixture passes in Worker, browser and Admin; no other search fold found by code search |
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
| Raw candidate rows per request do not exceed `W`, independent of the collection size; probes and hydration reads are counted separately and are proportional to the page and the query class | Counter assertion per selected query class, not a mandatory multiple of `W` (S5) |
| Live pagination: unchanged data gives exactly-once complete order; concurrent mutation deviates only for mutated Films | Both tests (S5) |
| **Same-name matching:** all tokens within one name (canonical, original or one alias); a query whose tokens fall in two different names of one Film does not match; a query whose tokens fall in different Films does not match | Semantic test against the oracle (S5) |
| **Substring:** a mid-word query of three or more characters matches and is verified against the full normalized name (a trigram candidate that does not contain the query is rejected: no false positive); a query token shorter than three characters matches only as a word prefix | Candidate-versus-verified test with false-positive fixtures (S5) |
| **Alphabetical and browse:** the complete selected set in canonical-display-title order with deterministic `film_id` ties; browse with no text and no filter covers the whole catalog; a selective filter or query yields empty intermediate pages that carry a cursor; no candidate subset is sorted in memory | Oracle fixture with a selective filter and text (S5) |
| **Domain sorts:** a sort over a domain value covers Films without a value after the valued Films, once each; an unready domain reports `unavailable`; basic search does not depend on any domain | Capability and phase-marker fixture per domain (domain cards) |
| One result per `film.id` in relevance, alphabetical, browse and domain orders | Duplicate-alias and cross-tier fixture per mode (S5) |
| Title: owner apply, revoke and conflict **with no later source observation and no reconciler pass**; the terms follow in the owner write batch; reviewed and automatic; `title_conflict` is not `title_missing` and never falls back; displayed title is current while the projection is stale | Resolver and owner-write fixture (S3, S5) |
| **Index-only repair:** a Film with a healthy localization projection and missing or stale terms is planned and repaired as its own fenced outcome with intent, receipt, readback and recovery; `noop` only when projection and terms both match | Reconciler fixture (S3b) |
| **Stale hit:** a stale term row returns `matchedStale: true` with a counted `indexLag`, never dropped, never a normal match | Hydration fixture (S5) |
| **Owner write proof obligations (implementation):** affected-Film detection on owner apply and revoke, including removed and redirected links; Film revision and owner authority fencing in the same commit as the term statements; realistic D1 batch statement, byte and binding limits against the current whole-set owner write (950 statements and 1 MB budget) without shrinking supported owner edits and without delayed index consistency; bounded affected-entity updates preferred over another whole-document design; any material contract change goes through the existing process | Owner-write fixtures on the real schema and D1 limits (S3) |
| Selected matching, order and browse contract verified on the actual schema; synthetic SQLite evidence is not a D1 measurement | Schema test and D1 measurement (S5) |
| Parity report covers all admitted Films with no unresolved or unavailable range; a report with a skipped range fails the gate | Report test (S3b, S4) |
| Writer coverage persists when AIR-775 replaces the admission writers | Writer-inventory test (S3) |
| **Driver selection (mandatory S5 acceptance):** for selective text, selective filters and domain facts the driver is chosen by the actual access pattern; the full ordered result sequence and full deduplicated coverage equal the oracle's under every plan; end-to-end logical page work (empty continuations, statement and row counts, latency) is measured on D1 and reported; no plan truncates candidates before ordering; no result cap, latency gate, queue or materialization is introduced | Oracle fixtures per plan and D1 measurement (S5). The 14 December 2026 amendment keeps this row. Functional readiness is [AIR-899](https://trello.com/c/dBmAI1Jw). The remaining per-class D1 work and latency measurement is mandatory on [AIR-934](https://trello.com/c/NESBAkyX) before Main and Admin |
| **Cursor and sort semantics:** the cursor binds sort, direction, driver, phase and authority scope; the sort key follows the displayed title (original title on `title_missing`, conflict kept typed); an unavailable filter or sort returns the typed capability and never broadens the result; an explicit id verdict stays a separate typed item | Cursor and sort fixtures (S5) |
| **Sort rows** are written, fenced, repaired and covered by parity with the term rows, including merge | Writer-inventory, reconciler and parity tests (S3, S3b) |
| Bare integer: identity hit first, same Film excluded from title pages, a `conflict` or `unavailable` verdict does not fail the title results | Dedup and mixed-verdict test (S5) |
| Letterboxd slug: indexed exact lookup of the untrusted `letterboxd_slug` claim, typed `unverified`, never forwarded to `resolveFilmIdentity` | Lookup and plan test (S5) |
| Search envelope: a mixed result stays HTTP 200 with per-item verdicts; envelope errors only for invalid request, stale cursor, authority unavailable | Envelope test (S5) |
| Merge: different source and survivor titles; **merge during projection lag keeps the authoritative source title, not the stale projection**; an owner conflict on the source is preserved as candidates, not elected; both merge writers keep source names as alias facts; old title, old alias and old id find the survivor; a full rebuild from authority reproduces the same results | Merge and rebuild test for `mergeFilms` and `retireFilm` (S3, S3b) |
| Writer coverage: no writer of `film`, `film_alias`, the projection or a merge bypasses the builder | Writer-inventory test (S3) |
| Backfill proof: the extended reconciler's dry-run parity report is zero before activation | Report (S4) |
| Typed input translation: each accepted spelling, a slug never treated as a Letterboxd id, a bare word never guessed as an id | Pure translation test (S5) |
| Id verdicts and statuses: API and HTML tables, malformed ids, `unavailable` 503 versus HTML 200; conflict returns a reason code and no competing ids | Verdict table (S5, S6) |
| Pending admission and Discovery observation are not results and have no permalink | Negative test (S5, S6) |
| **Link compatibility (mandatory):** every existing URL form keeps working: `tmdb_<n>`, `tmdb_tv:<n>`, bare Letterboxd id, `film:<id>` in colon and percent-encoded form, old redirect ids through `film_redirect` (depth and cycle typed), and the `return` parameter flows; **no consumer emits a `/film/<film.id>` link before these compatibility tests are green on the deployed route** | Route, redirect and return-flow compatibility tests (S6) |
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
- No UI design (S7, S8 own it with Visual QA); no mid-word or sort UX beyond the contract.
- Facet contracts for availability, personal and prediction fields (they follow their domain ADRs).
- The work-bound value `W`, the term table's physical names, the trigram chosen as driver and any more selective driver (measured and fixed in S2 and S5; correctness is the oracle).
- Whether competing ids are ever exposed in a conflict item (owner-only Admin detail, separate typed extension).
- The people and plot search scopes of the Main grid: they stay client-side over the programme grid until Person search and a plot index have their own decision.

## Owner selections

**Owner selections (recorded 5 December 2026; provenance: the [PR comment](https://github.com/vladimino/iptv-watchlist/pull/1250#issuecomment-7439145365); accepted with the ADR on 2026-12-05).**

| Choice | Selected | Where it lands |
| --- | --- | --- |
| C1.1 matching | B: true normalized substring, prefix below three characters, verified against the full name | decision 4 matching and drivers |
| C1.2 browse | C: the whole canonical catalog can be browsed with no text and no filter; filters only narrow | decision 4 modes |
| C1.3 order | B: relevance by default for a title query; optional alphabetical order by canonical display title, also for browsing | decision 4 orders |
| C1.4 domain sorts | B: an extensible sort contract delivered as owning domains become ready | decision 4 domain sorts |
| C1.5 token semantics | B: all tokens within one name; no cross-name mixing | decision 4 matching |
| C1.6 cost bound | delegated engineering: `W` is a raw candidate budget per request, no minimum length, no result cap | decision 4 continuation |
| C2 canonical link | A: the permanent `film.id`; existing TMDB and Letterboxd links keep working (mandatory) | decision 5 and S6 |

C3 stays settled by ADR 0237. These product selections are part of the Accepted design. Acceptance authorizes offline and dark implementation of the slices only and authorizes no schema apply, backfill, production mutation or activation; the mandatory S5 proof obligations (indexed driver selection by selectivity, complete global order, no request storm, D1 measurement) and every writer, fence, repair, parity, Russian-first and compatibility condition stay binding.

## Alternatives considered

- **A. Derived normalized term index in D1 with an index-order resumable traversal (selected).** Indexed, complete, rebuildable, no second authority; costs about 42 rows per Film in the selected-contract fixture (about 10 for the earlier prefix-only design), a builder in every inventory writer and an extension of one existing reconciler.
- **B. FTS5 virtual table.** Rejected as the default: it needs the same pre-normalization (the fixture showed `ёжик` not matching `ежик`), adds shadow tables and a tokenizer contract whose D1 limits are not verified here, and does not itself give verified same-name substring matching. Reopened only if S1 or S2 conformance shows a measured benefit; the query classes, cursor and acceptance matrix do not change.
- **C. A capped term-range read, de-duplicated and ordered in the Worker.** Rejected by the Coordinator review and by the fixture: a limit on raw term rows before the distinct-Film and best-rank step can omit or starve results; the resumable index-order traversal replaces it.
- **D. Sorting a capped candidate set by title in the Worker.** Rejected: it omits results. The selected alphabetical order is a traversal of the sort rows with verification instead (decision 4).
- **E. Snapshot-pinned pagination.** Not built by default: a snapshot of a live index has a storage and invalidation cost; honest live keyset semantics are stated instead.
- **F. Another projection over the aggregate or the programme document, or a shared aggregate as the search source.** Rejected: it repeats the cause and keeps the whole-document reads (ADR 0237 makes the aggregate optional).
- **G. Do nothing.** Rejected: the product requirement and ADR 0237 decision 7 are not met.

## Consequences

One contract makes Main and Admin agree by construction, makes every Film reachable, and retires three search normalizers, six private title computations and the document-based status. Cost: derived rows of about 42 per Film in the selected-contract fixture (the earlier prefix-only estimate was about 10); a builder in every inventory writer with a writer-inventory test; two merge writers that now preserve source names; the owner write path gaining a term step; one existing reconciler extended with an index-only repair outcome and a parity report; the substring candidate index (about four times the prefix-only rows) and the sort rows; a status behavior change for a document-era `409`; and a new canonical link (C2). Risks: titles are skewed, so the work bound `W` and the per-request statement counts must be measured on D1; facets and domain sorts stay `unavailable` until their domains are keyed by `film.id`, so the first Main experience is title and id search, alphabetical browse and membership; a very selective alphabetical query costs more requests; the Russian-first outcome depends on the localization card; the index must never become a second identity authority, which is why it holds no external identity claim and decides nothing.

## Amendment of 14 December 2026

Accepted. Approval source: [Controller record of the owner decision](https://trello.com/c/dBmAI1Jw#comment-6b201addc2e7e182d70b38a6). Decision date 2026-12-14.

[AIR-899](https://trello.com/c/dBmAI1Jw) accepts the functional reader proof. R1 showed the indexed driver shapes and a selectivity count of 501. R2 attempt 7 exhausted eight classes on one throwaway shadow with ordered, deduplicated parity and stayed inside the approved caps ([evidence](../evidence/architecture/air-899-s5b-r2-attempt7-2026-12-14.md)). `workBound` 200 and `setMax` 500 stay. `writerIntegrity` inconclusive is not writer acceptance.

The per-class D1 logical page work was not retained: empty continuations, driver rows versus probe and hydration, and latency. That measurement is not waived and is not reconstructed. It remains mandatory on [AIR-934](https://trello.com/c/NESBAkyX) before Main ([AIR-935](https://trello.com/c/QjnkoWUB)) and Admin ([AIR-936](https://trello.com/c/JbaMmIU0)). This amendment does not authorize a route, a flag, a further R2 run, or production activation. The earlier evidence and the original decision text stay as written.

## Amendment of 23 December 2026: the «Недавно изменялись» order

Accepted. Decision date 2026-12-23. Approval source: [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2080#issuecomment-8011756796). Card [AIR-1035](https://trello.com/c/Db80UEVv).

The Product Owner, verbatim: «все можно сделать очень просто: при каждом из важных для фильтра действиях обновлять одно поле, что-то вроде personal_updated_at, а потом по нему сортировать. ничего более комплесного наворачивать не надо» and «конечно одобряю вариант с одним полем, предложенный мной. бери следующий свободный номер, вероятно, 0096».

- One nullable `film.personal_updated_at` with a partial index (migration 0096). It is a display-order timestamp, not an authority for any fact.
- Set only by a real change: Watchlist add and remove (the membership writer of the sync), watched and unwatched, rating set, change and remove, «Начал просмотр» set and unset, «Особо жду» set and remove. A no-op re-sync, the one-time membership baseline and a bulk export import do not set it. A films-list scan sets it only when it replaces a stored rating or watched value, never on a first observation; so a first rating or viewing that arrives only through the films list does not move the Film. A merge keeps the later value on the survivor.
- The reader gets the sort `recent`, for a browse only: changed Films by time (newest first), then all others alphabetically. It is the default of `/films` without a text query. Each page stays a bounded indexed keyset read.
- Before the migration every writer behaves as before and `recent` answers the alphabetical order.
- A one-off script fills the value from the actions of the last 30 days, under its own owner operation approval.

## Recovery and migration boundary

This record is documentation only; reverting it changes no data. The derived table is droppable and rebuildable from authority; dropping it makes the new search route answer `unavailable` while the existing grids are untouched. Code rollback never reverts D1, R2, markers, Access or schedules. The schema apply, the backfill, route activation and every consumer cutover are separate owner-authorized production operations; an Accepted ADR authorizes none of them.

## Evidence

- **Original decision:** [AIR-654](https://trello.com/c/ikRazN31) owner disposition of 5 December 2026 (restart, Freeze lifted, new scope); Coordinator design reviews of PR 1250 (HOLD at `c81656a` and `0efcdbf`, PASS at `7e15886` and `5696965`); owner decision of 2026-12-05 (Accepted, option A).
- **Implementation:** none.
- **Dated verification:** [traversal, oracle and query plan fixture](../evidence/architecture/air-654-canonical-search-query-plan-2026-12-05.md) (offline, synthetic, 5 December 2026, 20 000 Films; sections 6 to 8 are the evidence for the traversal, sections 3 and 4 are historical and not a bound), and the accepted audit (code inspection at `e91c8b8`; consumers and writers re-read at `2c5a063`).
- **Uncertainty:** no D1 measurement; the SQLite `lower()` and FTS5 facts and the plans are from a local SQLite build and are to be re-proved on the D1 runtime in S1 and S5; real title skew and Film count are not read; the trigram row estimate is an estimate; availability, personal and prediction facets depend on undelivered domain contracts; whether a Russian automatic title source exists today is not established; the exact interface between the owner write and the projection is to be agreed with their owners; the owner's selections and the Accepted disposition are recorded.

## Follow-ups

Atomic cards S1 to S10, S3b and the Russian-first title card are registered at roadmap reconciliation after the owner's decision; this record registers none. Interface to [AIR-775](https://trello.com/c/JrqUlFXd): the builder. Event consumers: AIR-774 and AIR-721. Read-cost items for F3 lookups, F4 and F8 are separate. Documentation to update with the owner's decision: [UI and read models](../architecture/ui-and-read-models.md), [Film/Person lifecycle](../architecture/film-person-lifecycle.md), the [catalog API reference](../reference/api/catalog.md) and the [D1 schema contract](../reference/data/d1-schema.md) at implementation.

## Amendment of 26 December 2026: the Film page address

Accepted. Decision date 2026-12-26. Approval source: [owner decision](https://trello.com/c/O8EQvdY7#comment-6b30084bd798bd7ef93a22e2). Card [O8EQvdY7](https://trello.com/c/O8EQvdY7).

**Selected:** the canonical address of a Film page is `/film/<film.id without the "film:" prefix>`, with colons not percent-encoded (`/film/tmdb:643413`, `/film/10oS`, `/film/tmdb_tv:109958`). Every older spelling (`film:<id>` literal or percent-encoded, `tmdb_<n>`, `tmdb_tv:<n>`, a Letterboxd id, a merged id) stays accepted and redirects (302, query preserved) to the canonical address once the Film is proven.

**Scope:** this replaces only the `/film/<film.id>` spelling in decision 5 and where later sections repeat it. A bare segment is read as `film:<segment>` first and only then as an older external id; `tmdb_<n>` is only the external alias. The API twin keeps its typed grammar. The permanent `film.id` remains the identity, and verdicts and statuses are unchanged.
