# ADR 0273: Admin reads the owning D1 facts live, by point and bounded list reads, with no shared snapshot

**Status:** Accepted  
**Original decision date:** 2026-12-23  
**Recorded at:** 2026-12-22, from `main` `3af9f58e`  
**Approval source:** [Delivery Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/1932#issuecomment-7973116129) (selected option: accept ADR 0273 as proposed, 2026-12-23)  
**Related work:** [AIR-868](https://trello.com/c/xcIAVP96); [ADR 0237](0237-d1-native-target-architecture.md) (target architecture), [ADR 0243](0243-canonical-film-search-and-read-contract.md), [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md); [current-state inventory](../evidence/architecture/air-868-admin-read-inventory-2026-12-22.md)  
**Supersedes:** None  
**Amends:** [ADR 0066](0066-ephemeral-letterboxd-archive-preview.md), [ADR 0170](0170-unified-identity-work-inventory.md), [ADR 0243](0243-canonical-film-search-and-read-contract.md) and [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md), as listed in [Retain, amend, supersede](#retain-amend-supersede)  
**Superseded by:** None  
**Amended by:** [ADR 0292](0292-letterboxd-archive-import-is-one-server-side-job.md) (Accepted 2026-12-24; [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2121#issuecomment-8031070982)): the S8 archive preview is retired instead of accepted, and S9 waits for the acceptance of the new import and the removal of the old flow. [ADR 0296](0296-owner-film-and-people-admin-with-platform-checked-person-names.md) (Accepted 2026-12-24; [owner record](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8046900185)): on the Films and People screens choice P1's "all catalogue" filter and queues are removed, as are the identity, metadata, external-id and prediction queues; the read API is unchanged.

## Context

`GET /api/admin/overview`, `films`, `people`, `health`, `limbo`, `identity-work`, the Film card review overlay, the title review and the archive preview read one "snapshot": the published pointer, the whole programme document, names and titles for every programme id, and the owner reviews. Film and Person records are projected from that in memory. Film search, the canonical Film card, Person search and card, the Person owner editor, metadata, posters, channels and settings already read D1 by their own identity. The full table, with code locations, is in the [inventory](../evidence/architecture/air-868-admin-read-inventory-2026-12-22.md).

Problems established from the code:

1. A request for one record, or a warm request, still reads and digests the whole programme document. The [AIR-857 measurement](../evidence/availability-admin-consumer-air-857-2026-12-22.md) (synthetic data, local D1) gives 38,144 rows read for the programme part of one snapshot.
2. Queues judge the programme's copy of a Film, not its canonical facts.
3. Film `identity-ambiguous`, `identity-rejected`, `metadata-failed`, `external-id-conflict` and Person `external-id-conflict` cannot be non-zero: their inputs are hardcoded empty. The page hides zero queues, so the owner reads "nothing wrong".
4. One pin covers facts that have no common version. An owner edit or a publication makes unrelated open lists stale (409).
5. Queues and health cover only programme Films and People, while search and cards cover every admitted one.

The root cause is that Admin collections are by-products of one publication document. Removing that premise is enough; a second projection of the same kind would keep it.

## Decision

Every Admin answer is composed, at request time, from the facts of their owning domains in D1. There is no shared Admin snapshot, no snapshot pin, no Admin-owned authority and no new materialized read model.

### 1. Product choices selected by the Product Owner (2026-12-22)

| Choice | Selected | Not selected |
| --- | --- | --- |
| P1: who quality queues and health cover | The programme by default, with an explicit "all catalogue" filter | programme only; whole catalogue only |
| P2: consistency of lists and queues | Everything live: no shared snapshot pin and no pinning of the published run | frozen cross-domain snapshot (a materialized model); pinning only the run (the author's recommendation) |
| P3: queues that are always empty | Revive or remove: `external-id-conflict` from claims and `metadata-failed` from enrichment `needs_attention`; remove Film `identity-ambiguous` and `identity-rejected` (Limb covers those observations); a queue that cannot be backed shows "unavailable" | keep showing zero |
| P4: title review | Keep today's restriction to Films in the programme | every admitted Film |
| Stale metadata queue | Remove it | redefine it as an overdue enrichment refresh |
| Queues over all catalogue that cannot be counted cheaply | Show them without a number, openable, with the long walk accepted (asked about Person name queues) | a number, or hiding them |

**Extensions accepted with this record:** the owner was first asked about Person name queues. The same rule applies to Film title queues over all catalogue (the coordinator's extension) and to Person `external-id-conflict` over all catalogue (added after the production read of 2026-12-22). The acceptance question named both.

### 2. Population

- **Programme** (default): the `programme` members of the current published run, read at request time. A member is mapped to `film.id` through its trusted, non-conflicting claim. A member with no Film, or with more than one owner, is a typed row with the stored key, no link and no action. It is never dropped, and it counts in `identity-unresolved`.
- **All catalogue**: every admitted canonical Film or Person.
- Programme People are the People of the programme Films' canonical credits, read through the shared credit selection.
- The mapping classifies for reading only. A card or an action resolves identity again with the Film identity resolver ([ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) decision 3 stays the attachment contract).

### 3. Queue definitions

A queue is a predicate over current facts. Titles come from the shared display title resolver of [ADR 0243](0243-canonical-film-search-and-read-contract.md) and names from the shared Person name policy; Admin states no precedence rule of its own.

| Queue | Source and predicate | Disposition |
| --- | --- | --- |
| Film `localization-missing`, `localization-provisional` | The shared title resolver: no winning value; a winning value of an automatic (unreviewed) tier | Retain; the S2 comparison reports differences |
| Film `localization-conflict` | the resolver's owner conflict and held values, and `localization_conflict` rows | Retain |
| Film `identity-unresolved` | the Film lacks a trusted Letterboxd claim or a trusted movie `tmdb` claim, or the member is unmapped | Retain today's meaning: a record known only by TMDB id, or only by Letterboxd id, is unresolved |
| Film `identity-ambiguous`, `identity-rejected` | none | Remove |
| Film `metadata-missing` | no `film_metadata` row | Retain. Not identical to today's test (the programme copy has no fetch stamp and no synopsis); S2 lists the differences |
| Film `metadata-stale` | none: it was the age of the programme copy against the programme clock | Remove (selected by the Product Owner) |
| Film `metadata-failed` | a `core` or `credits` row of `catalog_enrichment_state` in `needs_attention` | Revive |
| Film `external-id-conflict` | a `film_external_id` row with `conflicting=1` | Revive |
| `fingerprint-not-current`, `prediction-not-current` | Predictions domain | Stay unavailable; [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) owns the facts |
| Person localization queues | the shared canonical name policy (status and same-tier conflict) | Retain |
| Person `external-id-conflict` | the key-conflict rule of the canonical Person card (a rejected assertion, or a key held by another or several People) | Revive |

`identity-unresolved` keeps its meaning from claims and does not wait for the typed external-id states of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md). A count covers only what was evaluated. `metadata-failed` answers with the number of Films that have enrichment state beside the population size, so a Film outside the producer's scope is never presented as healthy. A predicate that cannot be evaluated answers a typed `unavailable` with a reason, never `0`.

### 4. Reads, cursors and drift

```mermaid
flowchart LR
    page["/admin, /admin/health, /admin/limb, /admin/identity"] --> api["Worker: GET /api/admin/*"]
    api --> pop{"population"}
    pop -->|programme| member["published_epg_member of the current run"]
    pop -->|all catalogue| film["film and person tables"]
    member --> facts["owning facts by id: claims, localization, owner reviews, metadata, enrichment state, credits"]
    film --> facts
    facts --> answer["typed answer: value, absent, unknown, conflict, unavailable"]
    api --> obs["current observation index (R2); its actions keep their pins"]
    obs --> answer
```

- Each request reads what it needs once. Statements that must agree are issued as one D1 batch, or checked against the authority marker after the reads; a held or moved Film/Person or Person authority is a typed 503.
- A list is paged by keyset: programme Films by the stored member key; programme People, who are derived from credits and have no member key, by canonical Person id; all catalogue by canonical id. A cursor binds the contract version, route, population, queue, query, limit and the last key. It binds **no** data version and no digest of the records.
- A cursor of another route, population, queue, query or limit is 400 `stale_cursor`. A publication, an edit or a merge never invalidates a cursor.
- **Stated drift.** Counts are computed separately from pages and may disagree with them. A row that enters before the cursor is not seen until the list is reopened; a row that leaves disappears; after a merge or a changed member key a row may repeat or be skipped, and the page drops repeated ids. Every answer carries `readAt` and the run id it used, for information only.
- A page does a bounded amount of work and may be empty with a `next` cursor. No cap truncates a population.
- A list filtered by a predicate examines at most one batch of the population per request. A sparse queue therefore answers empty pages with a `next` cursor. The worst case is the population divided by the batch size: with batches of 500, about 30 requests for about 15,000 Films and **about 483 for 241,102 `person` rows** (production read of 2026-12-22, read-only, by the coordinator). The long walk was accepted when the figure given was about 95,000 (about 190 requests), and the acceptance on 2026-12-23 named the larger one. So that the owner does not click hundreds of times, the page continues by itself over empty pages until it has a row or reaches the end, shows how much was examined and offers a stop.
- A queue-scoped search over the programme matches names of the queue's own rows. Over all catalogue it uses the shared search readers and then the predicate. Person search over all catalogue needs the Person search index of ADR 0270 and is `unavailable` until that index is open. Migration `0092`, which creates it, was applied to production on 2026-12-22 at 22:10Z (schema 92) with the search marker closed (reported by the coordinator).
- Over all catalogue, a count is returned where SQL can compute it without restating a shared rule and within section 7: the Film identity, metadata and external-id queues. The Film title queues, the Person name queues and Person `external-id-conflict` are shown without a number, can be opened and page to the end. The owner selected this for Person name queues. It is extended to Film title queues (shared resolver per record) and to Person `external-id-conflict` (its rule asks who else holds each key, across 241,102 People, and is not expected to fit the overview limit). Both extensions were accepted on 2026-12-23.
- An unavailable or uncounted queue stays visible and can be opened: it shows its reason, or its list. Today the page hides a queue whose count is zero or absent; only a counted zero may stay hidden.

### 5. Diagnostics, Limb and identity work

- **Health** for the programme evaluates the same population with the existing health model. D1 holds no fetch time, so age-based metadata staleness cannot be judged. Today's `metadataState` answers `stale` for a present record without `metadataAt`, and treating it as fresh would read healthy. S6 therefore changes the model, not only its inputs: the composer declares the metadata age unevaluated, `metadataState` then makes no freshness judgement, and `DataHealth` adds one `metadata` subsystem issue of category incomplete with a new reason `metadata_age_unknown`, so the subsystem is never `clear` or `clear_in_scope`. S6b and S7 use the same input. Missing and partial metadata are still reported.
- **Health for all catalogue** (not built: [amendment (4)](#amendment-2026-12-23-4-no-all-catalogue-data-health)) uses the same model over one keyset batch of Films per request and names how many were examined. Its groups are identity, localization and metadata (per batch, coverage partial) and posters (the existing canonical coverage, full counts). Fingerprint and prediction are "not evaluated" until ADR 0245 provides computed facts. No health rule is restated in SQL.
- **Limb** evaluates current facts on each request and has no list pin and no 409. The programme tuple, the prediction queue version, the view index version (which moves on every prediction or ratings commit) and the coordination versions stop being part of it. Its items keep the health model's order (severity, category, subsystem, subject kind, subject id, issue id), which is total. The cursor holds the contract, filter, limit, the evaluation clock of the first page and the order key of the last item served; the next page starts strictly after that key. An item whose severity changes between pages may repeat or be skipped. Totals and counts are per request.
- **Identity work** pages its Film, observation and Diary lanes by their own order, not the health order: age, oldest first with unknown age last, then row key. The cursor holds that age and key; the evaluation clock in the cursor keeps ages stable between pages. It no longer pins the Limb tuple or the archive registry. A cursor inside one Letterboxd archive keeps that candidate document's etag, and the admission lane keeps its authority generation check: both are versioned objects.
- Whether an observation action is available is judged live. The action itself, discovery recovery, group assignment and prediction recovery keep their own pins and refusals.
- Prediction facts keep coming from the route ADR 0245 controls. Removing the programme document from these reads does not depend on that route's flip.

### 6. Actions

Writes keep their own checks: owner-only Access, Origin and action header, `requestId`, expected version or revision, digest-bound confirmation, readback before success. None of them used the snapshot pin as a lock.

The title review stays allowed only when exactly one member of the current published run maps to the Film. Its record is built by a point read; the write and its readback are unchanged. Because the record's version is computed from canonical facts instead of the programme copy, a form left open across the switch may answer `version_conflict` once. The record offers only persisted title options: the effective title, the original title, `film_alias` rows and owner-stored aliases. Alias strings that exist only in the programme document or the built-in dictionary, and the programme's EPG title, are not offered unless already persisted; S5 reports that difference before it merges. The `pin` of the Film card review is removed; a `pin` sent by an old tab is ignored.

GET routes write nothing. Admin adds no writer, no resolver and no identity rule.

### 7. Cost and the measurement gate

Live composition does not read only the rows it shows: an overview or a queue evaluates a whole population or a batch of it. The sizes below are estimates, not measurements.

- **Programme population:** about 390 members (the synthetic shape of the AIR-857 evidence) and on the order of 3,700 People (estimate). A production read of 2026-12-22 (read-only, by the coordinator) gives 241,102 `person` rows, none without a `person_record`, and 395 credits on the largest Film. The programme set does not grow with the Person total, but its credit rows do with large casts: at most about 154,000 if every member were as large as the largest, and about 6,000 to 10,000 at a typical cast (estimate, not measured). The per-Person reader issues several queries per Person and cannot be used: it would exceed the limit of 1,000 queries per Worker invocation. S3 adds a batched name-fact reader that takes a set of Person ids, reads names, sources, redirects and external keys with one statement per kind per batch of 500 ids, and feeds the same name policy: about 8 batches and 50 statements for the programme, one batch per all-catalogue page, whatever the Person total. Film facts are read the same way.
- **Budget:** at most 200 D1 statements per request. A programme overview is expected to read tens of thousands of rows, the same order as today's 38,144 for the programme part alone, so no saving in rows is promised. What goes away is the document decode and digest.
- **All catalogue overview:** it counts only the Film queues named in section 4, scanning about 15,000 Films (synthetic shape) and their claims, so the order of 100,000 rows or more. No Person queue is counted, so the 241,102 `person` rows are not scanned; the answer's Person total, if shown, is one index count of about 241,000 entries and stays inside the limit. It runs only when the filter is chosen.

**Gate before each switching slice merges.** A local workerd D1 script over production-shaped data records statements, rows read and time for the changed routes, and the same for the route on `main` at that time, which is the baseline. The data shape uses production sizes (measurement M1 of the inventory, owner authorization needed). The [AIR-857](https://trello.com/c/dGqVvdHr) pull request merged its measurement and a prepared switch; the Admin loader still reads the completed programme. If that switch lands first, the baseline is lower (synthetic programme part: 27 rows) and the record shows it; live composition cannot match that row count, so rows have their own limit.

A slice does not merge if a request exceeds 200 statements or a limit below; then the design returns for a decision. The limits are ceilings set by this record, not measurements.

| Route | Rows read, at most | Time |
| --- | --- | --- |
| Programme overview | 100,000 | see below |
| Queue or list page | 20,000 | not above baseline; 2,000 ms over all catalogue (no baseline) |
| One record or card review | 2,000 | not above baseline |
| Health, programme | 100,000 | not above baseline |
| Health, all catalogue, one batch | 20,000 | 2,000 ms (no baseline) |
| Limb; identity work | 100,000 each | not above baseline |
| All-catalogue overview | 1,000,000 | 2,000 ms (no baseline) |
| Archive preview | 100,000 | not above baseline |

At 241,102 People the limits above are expected to hold only with the Person queues uncounted. Two are tight and may fail at their gate: the programme queue page for People, which reads the programme's credits to find its members, and the one-record limit, which a card must not meet by reading a whole large cast: the review record reads no credits, and the cards keep their existing bounded credit and filmography pages.

**Overview while two loaders run.** The first of S2 and S3 to merge leaves the snapshot load in the overview for the other kind, so the whole request cannot be faster than today. That slice gates its new part on its own: the row limit above and at most 1,000 ms. The second of the two removes the snapshot load from the overview, and at that switch the whole overview must not take longer than the baseline measured before the first.

## Alternatives considered

- **Keep the pinned cross-domain snapshot** and feed it from D1. The domains have no common version, so this needs a materialized model with rebuild and exit rules. No workload justifies it. Not selected (P2).
- **Pin only the published run.** Membership would be stable while paging, at the price of 409 after every publication. Recommended by the author; the owner selected live reads.
- **A derived Admin queue table.** Faster counts, but a second state with writers in every domain. Rejected under compute first; to be reopened only with a measured workload that bounded reads cannot serve.
- **Leave the snapshot and only shrink it** (the AIR-857 switch). It removes show reads and much of the cost, but keeps problems 2 to 5.

## Consequences

- The owner no longer meets "reload the page" after a publication. Requests no longer decode and digest the programme document; their row cost is in section 7 and is not promised to be lower.
- Counts can disagree with a list for a short time.
- Queue numbers will differ from today's at each switch, because they start judging canonical facts. The switch acceptance must explain the differences.
- Queue order changes from locale order to key order.
- Mapping several hundred members to Films on each overview has a real cost that is not yet measured. If the section 7 gate fails, the switch stops; storing the Film id on members would be a schema decision of its own.
- Film title queues, Person name queues and Person `external-id-conflict` over all catalogue have no number, and a walk of a sparse Person queue can take about 483 requests.

### Retain, amend, supersede

| Contract | Disposition |
| --- | --- |
| [ADR 0237](0237-d1-native-target-architecture.md), 0245, 0246, 0244, 0236, 0242 | Retain; their domains keep ownership of facts and writers |
| [ADR 0243](0243-canonical-film-search-and-read-contract.md) and [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md): queues, health and limb keep the pinned snapshot until their own card | This record is that card's decision |
| [ADR 0170](0170-unified-identity-work-inventory.md): identity work validates the Limb snapshot tuple | Amend: keyset lanes; it validates only the candidate document and authority generation of section 5 |
| [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) | Retain. Admin stops reading the programme document; the publisher's sealed reads stay |
| [ADR 0072](0072-owner-reviewed-localization-overlay.md) and owner-review writers | Retain; the whole-document commit is not changed here |
| [Admin read contract](../reference/domain/admin-read-contract.md) and [Admin API](../reference/api/admin.md) pin, snapshot and in-memory `AdminQuery` paging | Superseded per surface at each switch, deleted at removal |
| Person `people` routes and the snapshot name review | Retire |
| [ADR 0066](0066-ephemeral-letterboxd-archive-preview.md) | Amend only the source of the programme members and their links; the parser, matcher rules, title and metadata matching and the no-write preview are retained |
| [ADR 0068](0068-letterboxd-archive-confirmed-apply.md) | Retain: confirmation, plan hash, scope and commit are unchanged |

## Recovery and migration boundary

No schema change, migration, flag, data write or backfill is part of this decision. Every merge to `main` deploys, so a slice is live when merged unless nothing calls it. A switch keeps the old code until it works in production; recovery is a revert of the switch. The old code is removed only afterwards. If a measurement shows that an index is needed, it is a separate numbered-migration card with its own number assignment and apply approval. Production readbacks need the owner's authorization.

## Delivery

Cards are registered after acceptance.

```mermaid
flowchart TD
    s0["S0 deep links use the stored key"]
    s1["S1 population and fact reader, not wired"]
    s2["S2 Film queues switch"]
    s3["S3 Person queues switch"]
    s4["S4 all-catalogue filter"]
    s5["S5 Film card review and title review by point read"]
    s6["S6 Health switch, programme"]
    s7["S7 Limb and identity work switch"]
    s8["S8 archive preview matches by claims"]
    s9["S9 remove snapshot, pin and old routes"]
    s1 --> s2
    s1 --> s3
    s1 --> s5
    s2 --> s4
    s3 --> s4
    s2 --> s6
    s6 --> s7
    s1 --> s8
    s0 --> s9
    s4 --> s9
    s5 --> s9
    s7 --> s9
    s8 --> s9
```

| Slice | Real prerequisite | Live on merge | Production acceptance (works in production) |
| --- | --- | --- | --- |
| S0 | none | Health, Limb and identity links use the stored key | sampled links open a found or redirected card |
| S1 | acceptance of this record | nothing | none; fixtures prove parity with today's projection and list every intended difference |
| S2 | S1; measurement gate | Live to the owner at once, no flag: Film counts, lists, queue search and queue card from D1; P3 Film changes and removal of `metadata-stale`; unavailable queues stay visible; Film pin handling gone from the page. Until the other of S2 and S3 lands, the overview still loads the snapshot for the other kind | each count equals a read-only SQL or resolver readback, or the difference is listed (titles, metadata-missing, identity); the Film queue routes read no programme document |
| S3 | S1; measurement gate | batched name-fact reader; Person counts and lists from D1; the queue card is the canonical Person card; the page walks empty batches by itself ([amendment](#amendment-2026-12-23-evidence-statement-count-and-the-owner-of-the-page-walk)) | same checks for Person queues; within 200 statements for the real population; a sparse queue continues over empty pages until a row or the end, shows how much was examined and can be stopped |
| S4 | S2, S3; measurement gate | the "all catalogue" filter; uncounted queues visible and openable | default view unchanged; SQL counts match readbacks; a sparse queue walks to its end |
| S5 | S1; measurement gate | review overlay and title precondition by point read | a member Film and a non-member Film card behave as before; title options compared with today's and differences listed; the owner's first title review shows conflict, replay and readback as before |
| S6 | S2 (same facts and definitions); measurement gate | programme Health without the programme document; the `metadata_age_unknown` model change | same-day comparison of groups with the previous answer, differences explained |
| S7 | S6; measurement gate | Limb and identity work with keyset cursors, without the programme, queue, index or coordination pins | paging survives a publication and a prediction commit with no 409; observation actions still refuse stale pins |
| S8 | S1; measurement gate; agreement of the owners of [AIR-623](https://trello.com/c/ogwMreGD) and the Letterboxd archive | archive preview takes programme members and links from claims; matcher and its title and metadata inputs unchanged in meaning | one archive gives the same matches; if it cannot, the slice does not switch |
| S9 | S0, S4, S5, S7, S8 accepted in production; `canonical_person_authority` read back as `canonical` in production | snapshot loader, pin, `films/<id>`, `people`, legacy name review and unused paging removed | every Admin screen works; a source test fails if Admin reads the programme document |

The [AIR-857](https://trello.com/c/dGqVvdHr) switch edits the same loader. It is not a functional prerequisite; whichever of the two changes that line second rebases on the first. A separate fix of the queue-view Person card is outside this graph.

## Acceptance matrix

| Requirement | Proof |
| --- | --- |
| No Admin answer needs the programme document | source inventory test (S9); read log in bundle tests |
| Point reads for one record; bounded pages for lists | statement and rows-read budgets measured on production-shaped data per slice |
| No fake zero | fixtures: each unbackable or unreadable predicate is `unavailable`; each revived queue has a non-zero fixture |
| Unavailable and uncounted queues are reachable | page test: both are shown in the queue panel and open to a reason or a list |
| Bounded cost | the section 7 gate: statement, row and time record per switching slice |
| Typed absent, unknown, conflict | unmapped member, two owners, held authority, missing row fixtures |
| Population | programme and all-catalogue fixtures, including a Film outside the programme |
| Live cursors | publication, edit, merge and prediction commit between two pages of lists, Limb and identity work: no 409, documented drift only |
| Actions unchanged | existing title, name, metadata, discovery and recovery tests pass; stale pins of versioned objects still refuse |
| Access and zero-write GET | existing GET write audit covers every changed route |
| Production behaviour | the per-slice acceptance above, recorded as dated evidence |

## Evidence

- **Original decision:** 2026-12-23, [Controller record](https://github.com/vladimino/iptv-watchlist/pull/1932#issuecomment-7973116129); the product choices of section 1 were selected on 2026-12-22
- **Implementation:** none
- **Dated verification:** [inventory, 2026-12-22](../evidence/architecture/air-868-admin-read-inventory-2026-12-22.md): code and documentation inspection; no production read
- **Uncertainty:** population sizes, parity of canonical and programme values, the cost of member mapping and of live counts are not measured. The Person search index exists in production since 2026-12-22 but its marker was closed, and its fill and parity are not read here; the inventory lists read-only queries for them

## Follow-ups

Implementation cards after acceptance, one per slice. Current state belongs to Trello and GitHub.

## Amendment 2026-12-23: evidence, statement count and the owner of the page walk

A review after the merge found the points below. They correct the record and assign work that was already decided. No product choice, limit or gate changes. Where the text above differs, this section applies.

1. **Evidence.** "Population sizes are not measured" and "no production read" describe the [inventory](../evidence/architecture/air-868-admin-read-inventory-2026-12-22.md) only. Section 7 also rests on a read-only production read of 2026-12-22 by the coordinator: 241,102 `person` rows, none without a `person_record`, and 395 credits on the largest Film. Still not measured: the programme member and People counts, parity of canonical and programme values, the cost of member mapping and of live counts.
2. **Section 7, batched name-fact reader.** "About 8 batches and 50 statements" does not follow from the four kinds it lists. One statement per kind (redirects; records with their external keys; key holders; names with sources and originals) is **4 per batch of 500**, 5 when a search also reads aliases. The [measurement](../evidence/architecture/air-1023-admin-live-reader-cost-2026-12-23.md) over a synthetic population of 4,257 programme People took 57 statements for the whole request, gates and membership included. The 200-statement budget is unchanged.
3. **Section 2, programme People.** "Read through the shared credit selection" keeps what today's programme view covers: every director and the **first ten actors** of each Film, the cut of the legacy Watchlist display record, in the selection's billing order. The sentence "no cap truncates a population" (section 4) is about batching and cursors and does not widen the population beyond that. The selection is written for one Film per statement and about 390 members would not fit the statement budget, so the reader reads the canonical credit rows of all members in one statement and applies the same order and cut; a test holds it equal to the selection.
4. **The page walk belongs to S3.** Section 4's behaviour (the page continues by itself over empty pages until it has a row or reaches the end, shows how much was examined and offers a stop) had no slice. S3 delivers it with the Person queues, the first sparse ones; S4 uses the same page behaviour for the uncounted queues over all catalogue. It is part of the S3 scope and acceptance in the delivery table.
5. **Today's meaning kept beside canonical facts (S1).** Until another decision: a historical name stays `provisional`, as the Person dictionary reads publish it; a conflict stored in an owner review keeps feeding `localization-conflict`, and an owner-reviewed text stays the preferred value; the programme copy of the current run is still read for what no owning fact holds: search inputs (EPG title, title aliases, programme names) and a programme name that stands in for a missing accepted name. No other fact comes from that copy. Removing the copy (S9) needs a decision on these.
6. **Row limits are not met by the Person routes on synthetic data.** The same measurement gives 137 thousand rows for all programme People (limit for the programme overview: 100,000, Films included) and about 36 thousand for one programme People page (limit: 20,000). Section 7's gate stands: S3 does not merge over a limit; the design returns for a decision.

## Amendment 2026-12-23 (2): what enters the localization-conflict queue

Product Owner decision of 2026-12-23, reported by the Delivery Controller for [AIR-1024](https://trello.com/c/Mw2z3pt8). The question was put with production examples; the selected option was «Как сегодня» (keep today's meaning). Where section 3 or point 5 above differ, this section applies.

- `localization-conflict` keeps **today's meaning** for Films and People: a conflict that involves a human decision (the owner's or a review), as today's projection shows it. It holds the resolver's owner conflict (Films), a canonical name conflict of the owner tier (People), a `localization_conflict` row with `authority = 'owner'` or reason `owner_kept` / `reviewed_kept`, and the conflicts of an owner review as today's view applies them.
- A value an automatic source holds against the accepted title or name does **not** enter the queue: neither the resolver's held values, nor two automatic names of one tier, nor a stored conflict of automatic sources.
- Production read of 2026-12-23 before the decision was applied: 0 Films in the queue today; held values would have added 65 of 390 programme Films, 34 of them differing only in spelling. People: 1 today, nothing added.

## Amendment 2026-12-23 (3): the overview time at the second switch

Product Owner decision of 2026-12-23 for slice S3 ([AIR-1025](https://trello.com/c/RNE658lu)), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2002#issuecomment-7994548929). Where section 7 ("the whole overview must not take longer than the baseline measured before the first") differs, this section applies.

- At the S3 switch the whole programme overview may take longer than the baseline measured before the first switch (631 ms, local workerd D1), as long as it is not slower than `main` before this slice (958 ms). The change measures 947 ms ([evidence](../evidence/architecture/air-1025-admin-live-person-queues-2026-12-23.md)).
- The row and statement limits of section 7, and every other time rule, are unchanged.
- Making the overview faster is a separate card, [AIR-1037](https://trello.com/c/StKeIkOV).

## Amendment 2026-12-23 (4): no all-catalogue Data Health

Product Owner decision of 2026-12-23 for slice S6b ([AIR-1029](https://trello.com/c/I6z4yGtD)), [approval source](https://github.com/vladimino/iptv-watchlist/pull/1932#issuecomment-8001533230). Where the text above differs, this section applies.

- **S6b will not be built.** Data Health (`/admin/health`, `GET /api/admin/health`) covers the programme only. The "all catalogue" filter of choice P1 applies to the quality queues, not to Data Health.
- The all-catalogue Health bullet of section 5 and the "Health, all catalogue, one batch" row of section 7 are withdrawn. The Delivery graph and table no longer contain S6b, and S9 no longer waits for it.
- **Reason:** the full poster coverage of such a batch alone reads 41,984 rows (read-only production measurement, `main` `de345268`), over the limit of 20,000 rows for one all-catalogue Health batch.

## Amendment 2026-12-23 (5): the archive preview with claim links

Product Owner decision of 2026-12-23 for slice S8 ([AIR-1031](https://trello.com/c/vSrTTnNw)), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2045#issuecomment-8004653428). Where the text above differs, this section applies.

- **The preview switches although four matches change.** The delivery table says that the slice does not switch if one archive cannot give the same matches. A read-only production comparison found four programme mini-series (`daU4`, `g97G`, `3tCe`, `1IUo`) whose programme document holds a movie TMDB id that their claims do not trust. With that id the preview held them as identity conflicts; with claim links they have no movie id, are compared and belong to the apply batches. The other 392 programme films are unchanged. The Product Owner selected: accept and switch ([evidence](../evidence/architecture/air-1031-admin-live-archive-preview-2026-12-23.md)).
- **What the run's programme document still supplies:** the title inputs (title, original, Russian title, aliases, year). Its TMDB id is not a link.
- **Not covered by this decision:** with the published EPG in D1 every preview reports drift, so no chunk is confirmable. That behaviour predates the slice and is unchanged.

## Amendment 2026-12-24 (6): a verified TV identity is a TMDB identity

**Accepted** 2026-12-24 by the Product Owner for [AIR-1123](https://trello.com/c/lGPlTtvF) (option: accept the clarification), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2201#issuecomment-8047542701). Clarification of the Film `identity-unresolved` row of section 3; where that row differs, this section applies. It was written when the row was compared with production: the six programme Films in the queue were all series or mini-series with a trusted Letterboxd claim and a trusted `tmdb_tv` claim ([ADR 0283](0283-a-tmdb-tv-film-links-letterboxd-and-tmdb-persons.md)).

- A Film is `resolved` when it has a trusted, non-conflicting Letterboxd claim and a trusted, non-conflicting TMDB claim of either typed scheme: `tmdb` (movie) or `tmdb_tv`. The two number spaces stay separate.
- A record known only by a TMDB id, or only by a Letterboxd id, is still unresolved. A member with no Film still counts.
- The same rule applies to the all-catalogue count, the review record (`canonicalIdentity` is `tmdb_tv:<n>` for a TV Film) and Data Health. No claim, writer or resolver changes, and nothing is written.

## Amendment 2026-12-25 (7): any admitted Film has a title review, and owner variants are Film aliases

**Accepted** 2026-12-25 by the Product Owner for [AIR-1122](https://trello.com/c/fWp7CVyr) (option A: any catalogue Film can get a Russian title, and an alternative translation is found everywhere), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2221#issuecomment-8051563515). It replaces choice P4 ("title review stays restricted to programme Films") and the membership sentence of section 6.

- **Subject.** Any admitted Film can be reviewed, in the current published programme or not. A Film has one owner entry: when one exists it is reused whatever key the programme spells the Film by. Without one, the key is the programme member's, otherwise a trusted claim of the Film (Letterboxd, `tmdb`, `tmdb_tv`). Several owner entries, or several members and no entry, choose no key (`ambiguous_review_subject`). A Film with no such key has no review.
- **Variants.** The owner commit, and only it, writes each owner variant (`provenance.added: 'alias'`, owner authority) as a `film_alias` row of kind `owner_title` and deletes the row when the entry no longer holds the variant. This runs in the batch that writes the entry, with the search index units, under the same Film revision and owner generation proofs. It adds no identity rule and no resolver.
- **Series.** A `tmdb_tv:<n>` entry key is linked to its Film like a `tmdb_<n>` key, so the owner title of a series is shown and found.
- **Revoke and rollback.** The rows are derived from the owner entries. Removing a variant or the whole entry removes its rows in the same commit; a Film merge or retirement carries them with the other aliases. A code revert leaves existing rows in place: they stay searchable and the older code does not remove them. Removing them then is a separate owner-approved operation (delete the `owner_title` rows and rebuild the affected search index entries). No migration.
- **Older variants.** Variants saved before this change get their row at the next owner commit that touches that Film's entry. No backfill is authorized.

## Amendment 2026-12-25 (8): the duplicate candidates may exceed the row limit

**Accepted** 2026-12-25 by the Product Owner for [AIR-1113](https://trello.com/c/FGdRwo3Z) (option: allow), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2253#issuecomment-8063677092). Where section 7 differs, this section applies.

- **Owner decision.** `GET /api/admin/people/duplicates` may exceed the limit of 20,000 rows read for a queue or list page. No new numeric ceiling was chosen. The same decision covers the Films list without a Russian title, recorded with [ADR 0296](0296-owner-film-and-people-admin-with-platform-checked-person-names.md).
- **Dated verification.** 26,193 rows read, 0 written (production, 25 December 2026, the route's statements run read-only, authority gates not counted): run 1, members 399, claims 1,194, casts 7,270, name rows 17,049, records 280.
- **Why not under the limit:** the pairs are a property of all programme People (ADR 0296 decision 5), so the name rows of all of them are read. Matching preferred names only would read less and miss matches on an original or stored name.
- **Frequency (engineering choice):** only when the owner opens the block, and again after a merge or an undo made with the block open.
- **Note, 26 December 2026 ([AIR-1196](https://trello.com/c/RQ3fbg30)).** The frequency above is no longer true: «Люди» reads the duplicates by itself, once per page visit, and again after a merge or an undo. The owner decision on the row limit is unchanged.

## Amendment 2026-12-25 (9): no Admin read of the programme document

**Accepted** 2026-12-25 by the Product Owner for [AIR-1151](https://trello.com/c/BuNw5ApD) (option: Admin stops reading the published programme document; the People list without a Russian name shows only dead ends of automatic enrichment), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2277#issuecomment-8065561423). Where the text above or an earlier amendment differs, this section applies; it closes the decision that point 5 of the amendment of 2026-12-23 left open.

- **Owner decision.** The owner manages the catalogue, not showings: that was the point of moving to the canonical Person. No Admin answer reads the run's programme document. The publication gives Admin the run id and its membership only.
- **What is gone.** EPG titles, programme title aliases and programme names are not searched or shown. A programme name no longer stands in for a missing accepted Person name: such a Person is `missing` over both populations. A member without a Film shows its stored key and no title. A conflict or a displaced name held only in that document is no longer counted.
- **People list (owner decision of 2026-12-25, later than the one above; [approval source](https://github.com/vladimino/iptv-watchlist/pull/2277#issuecomment-8067027746)).** «Без русского имени» of «Люди» shows only the People automatic enrichment cannot name, who need the owner's decision, among the directors and the first ten billed actors of the Films the owner watched, rated or has in the Watchlist. It does not cover the whole catalogue: the owner will not name everyone by hand. This replaces "The People lists stay over the programme" of the [ADR 0296 amendment](0296-owner-film-and-people-admin-with-platform-checked-person-names.md#amendment-2026-12-25-the-films-list-covers-the-whole-catalogue) for this list.
- **Dead end (engineering reading of the enrichment code).** No lookup or AI step is pending, and: a name row is `needs_attention`; or the AI step is over, whatever it ended with; or a key is asserted but not held (conflicting, untrusted or ambiguous), so the lookup closed `no_proven_key` and the model never gets a known inventory; or TMDB answered without a Russian name and the Person is outside the history cohort or has no name to translate; or there is no TMDB key and the Person has no name or is outside the history cohort. Pending means a signal not yet admitted, or a `due` or `deferred_repair` row (a pending row of a source with no key to ask is not waited for). `deferred_repair` is retried without end, so such a Person is never listed. The candidates are then judged by the `localization-missing` rule ([route contract](../reference/api/admin.md#the-people-list-without-a-russian-name)).
- **Kept.** The prediction queue rebuild after an owner's policy exclusion still takes `programme.json` as its input. It is not an Admin answer.
- **Engineering verification, 2026-12-25.** Production, read-only, with an earlier and narrower dead-end condition: 12,427 People in scope, 840 dead ends (766 with neither a TMDB key nor a name); one batch of 30 Films read under 500 rows for the Films and credits and about 6,100 for the dead-end statement, under the section 7 limit of 20,000 for a list page. Neither figure was measured again after the condition was widened. They do not include the earlier-Film check, the People reads of the served page or the authority gates: the check reads the filmographies of at most `limit` People by an index on Person, role and Film, and the served People are read by the point reads of the Person queues. On a local database of the same order (234,000 People, 656,000 credits) with the final statements, each of the four list statements searches its tables by an index and took at most 11 ms over all 86 batches; CPU time and whole-request rows read were not measured on D1. `tests/admin-name-dead-end.mjs` fails if a statement starts to scan a table.

## Amendment 2026-12-25 (10): the admin home «Обзор»

**Status:** Accepted, 2026-12-25 (owner; selected options: build «Обзор» from the shown mockup, «Да, делай», and merge it with the Films, People and Limb counters to follow, «Мержить, счётчики следом»). **Approval source:** [Delivery Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2311#issuecomment-8076076002). The owner was not separately asked about the itemised list of data problems, which leaves the Admin UI.

The new admin home has traffic-light tiles for every Admin section and background process, and a list of actions. It replaces the «Здоровье данных» page.

- **One bounded read.** `GET /api/admin/dashboard` reads point records, the newest scheduler ticks over a 48-hour index window, and the small Channel, import job and Monitor incident tables. No statement of it scans or counts a table that grows with the catalogue.
- **Verdicts are not recomputed.** Process verdicts are the Monitor's stored ones; with the Monitor off, unread or silent for more than three hours they are unknown. The programme, Ratings and Watchlist tiles are also coloured by the age of their last success, so they keep a colour without the Monitor. A tile whose own source cannot be read, is quarantined or has failed is never green, and a failed alert delivery is shown as a fault of the Monitor.
- **No cheap number, no number.** Films, People and Limb have no bounded honest count, so their tiles are grey. Catalog Enrichment disagreements and its queue size are not shown for the same reason: counting them walks `catalog_enrichment_state`.
- **The health page is retired.** `/admin/health` redirects to `/admin`. `GET /api/admin/health` and its evaluator stay for the MCP Admin reads.

## Amendment 2026-12-25 (11): «Обзор» in three tabs

**Status:** Accepted, 2026-12-25 (owner; selected option: variant B, tabs, of the shown mockups). **Approval source:** the owner's selection «B: по вкладкам» in the delivery session.

This replaces the tiles of amendment 10. Its bounded-read rules stay.

- **Three tabs.** «Разобрать» lists only what waits for the owner, with the action in place, and names every process with no verdict; «nothing to sort» is said only when nothing is unread or unknown. «Журнал» is technical: the stored run records of the background processes (start, end, duration, outcome, stop code, counters, run id, stored error text and the raw record), filtered by process on the server and by failures among the loaded records. The owner rejected on review the first form of this tab, a short copy of «События». Cloudflare log lines are not shown; that is a later step. «Процессы» lists the background processes with their switches.
- **Bounded reads.** A journal page is at most 20 records by `(type, sort_key)`, or in feed order for all processes. The dashboard adds at most five `enrichment` Events by the type index. The page reads the Events feed and at most five pages after the last seen number, and three unsorted channels without show presence.
- **Films that exhausted their attempts are not listed here.** Their read (`GET /api/admin/settings`) walks `catalog_enrichment_state`, about 45,000 to 90,000 rows: over the 20,000 limit. A list with a retry per Film needs a partial index, which is a migration and is not part of this change.
- **No new writes.** Every action is an existing owner route, including «Запустить сейчас» ([ADR 0307](0307-owner-run-now-of-background-processes.md)), which asks first and is never resent by the page. Nothing is copied to the clipboard.

## Amendment 2026-12-27 (12): «Обзор» withdraws a stored verdict its own live read disproves

**Status:** Accepted, 2026-12-27 (AIR-1215; owner; selected option «Да, так»: keep the panel withholding a stored alert that its own live read disproves, not only fix the rule). **Approval source:** [Delivery Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2430#issuecomment-8119173725). The owner had first required one source for the panel, the footer and monitoring ([record](https://github.com/vladimino/iptv-watchlist/pull/2430#issuecomment-8118724624)), and then chose this mechanism knowing that Telegram and the MCP reads may show the alert until the next hourly tick.

This narrows "Process verdicts are the Monitor's stored ones" of amendment 10. Its bounded-read rules stay.

- **What is withdrawn.** A stored Discovery or EPG issue is not shown, and does not colour its process, when the same request's own read proves that `MonitorPolicy` would not raise it (`MonitorPolicy.disprovedLive`): for Discovery, the shared queue classification says the queue is proven empty (also under a live writer that owes no work) or paused; for the programme, the published generation is newer than the last due time.
- **What proves nothing.** An unread, unconfirmed or owed state withdraws nothing. Quarantine, resource limit and authority issues are never withdrawn, and neither are the other streams.
- **Unchanged.** The Monitor stays the only writer of incidents and alerts. The stored incident, `GET /api/monitor/status`, the MCP status reads and the Telegram messages change only at the next hourly tick, so they can differ from the panel until then. No new D1 read and no write.

## Amendment 2026-12-27 (13): the predictions row follows the footer

**Status:** Proposed, 2026-12-27 (AIR-1223). The owner decided it in the delivery chat: all three indicators have one source, the footer's, and a quota stop is not a problem to report. **Approval source:** pending; the Delivery Controller records the decision on the pull request that adds this amendment, and it is linked here before merge.

This narrows amendment 12. The «Прогнозы» row of «Обзор» shows the footer's verdict only: no stored incident makes it red. `MonitorPolicy.disprovedLive` also withdraws a stored prediction incident when the same request's footer row is working, and always withdraws the retired `predictions_no_progress`.
