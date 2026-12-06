# ADR 0246: Personal facts (rating, watched, Diary viewings) are D1-native relational facts keyed by `film.id`, with append-only provenance history, evidence-accounted historical reconciliation, a three-valued read contract, and retirement of the whole-document Personal store

**Status:** Proposed  
**Original decision date:** not decided (design only; the owner's concept direction is recorded below and is not ADR acceptance)  
**Recorded at:** 2026-12-05, design pinned to `main` `6ae7759`, revised after the independent design review of HEAD `97964a2` (no Personal path changed in `main` since)  
**Approval source:** not documented (the ADR-specific Product Owner decision is recorded by the Controller on the PR; it does not exist yet). Concept direction only: [owner concept direction, AIR-829](https://trello.com/c/cBHFpMrP#comment-6b14800c33574ec027bab5d2) (D1 = B, D2 retained, D3 = A) and [consolidated Coordinator handoff](https://trello.com/c/cBHFpMrP#comment-6b14804dfbbb5aa920827fbd).  
**Related work:** [AIR-829](https://trello.com/c/cBHFpMrP) (this record); consumed admission stages [AIR-826](https://trello.com/c/wQLbejbF), [AIR-827](https://trello.com/c/tIMnPvrM), [AIR-828](https://trello.com/c/ZKT4AMr0) (S5a/b/c of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md)) and S6, S9, S10 of the same record; held [AIR-649](https://trello.com/c/AmxRHJOS) and [AIR-651](https://trello.com/c/qOmC8529) (recommendation only, decision 12); evidence [AIR-829 inventory and feasibility](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md); parent contract [ADR 0237](0237-d1-native-target-architecture.md)  
**Supersedes:** None as a whole. It amends and supersedes in part the clauses listed in decision 13. Effective only on Acceptance; the runtime described is unchanged until its (not yet created) delivery cards land.  
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) fixes the cross-domain contract: one `film.id`, facts keyed by it **at write**, three-valued absence, no read-time attribution, indexed N-reads, and retirement as part of done. Personal ratings and Letterboxd facts are the largest remaining holder of the former document architecture (AIR-749 L1, L2, L3, L6, L7, L9). Verified at the pinned commit (anchors in the [evidence report](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md)):

- All mutable Personal JSON lives in `ratings_document` in 60 000-byte parts; a read assembles every part and a write deletes and re-inserts them with a CAS. Every fenced write also bumps one shared `ratings_domain_authority.generation`. That generation is **load-bearing for named consumers** (decision 6.3), not only a serialization side effect.
- Facts are keyed `tmdb-<n>` or `lb-<lid>` through the `links.json` alias map; `film.id` appears nowhere in the Personal store.
- Fact precedence is evaluated against the **effective state**: the greater of the stored fact and the scan-summary observation of the same film (the floor, [ADR 0024](0024-letterboxd-scan-summary.md)); an equal effective `observationId` is a no-op before the Diary tie-break (`applyObservation`, `src/letterboxd-facts.js`). Rating history carries the previous value and observation, `sourceRef` and `recordedAt`, historical `rolled_back` entries and repeated occurrences.
- Every fenced Ratings batch carries more than the fact: the marker assertion, the executor or sync-epoch fence, the reservation `effectGuard` over the Diary-identity document, the `admissionGuards` over Film-domain operation history, and the generation bump. Which of these ride in which batch decides where a stage may be cut.
- `ratings_view` is a per-alias projection whose overlay scans in keyset pages of 300 under a 20 000-row ceiling; above it, or when the domain is held, the overlay throws, and the Finds route and the prediction queue rebuild (which uses no personal field) fail with it.
- The production Film Page API emits `watched:false` for a missing, NULL or unknown value ([ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) decision 5 requires three values; only the inert aggregate seam implements them), and three different "consumed" definitions coexist in the client.

What already works and must not be lost: the fact comparator and source ranks ([ADR 0023](0023-letterboxd-user-facts.md)), the Diary `ingestedAt` tie-break and recent-window rules ([ADR 0067](0067-diary-recent-window.md)), transition history (A→B→A), scan floors, the D1 marker and its fenced writers ([ADR 0084](0084-d1-authoritative-ratings.md), [0162](0162-d1-only-authority-retire-rollback-toolchain.md)), and the atomic terminal disposition with its history assertion ([ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [0222](0222-letterboxd-import-coordination-documents-in-d1.md), [0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md)).

## Owner concept direction (not acceptance)

Recorded on the card and not re-asked: **D1 = B** phased cutover by *proven transactional boundaries*, one authority per fact at any moment, no lazy dual-read, per-stage parity, fence, drain, rollback or forward recovery and retirement; **D2** keep ADR 0023 decision 7 (authoritative current fact-state plus atomic append-only history with provenance), Watchlist membership stays outside Personal ([ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md)), no history event for an unchanged reread, keep the ADR 0067 tie-break, scan floors and transition history, `effectiveOn` separate from `observedAt`; **D3 = A** honest three-valued API, no global unknown badge or filter, a complete read without a fact may be a first-watch candidate but never means `watched=false`, verified `watched=true` or a non-null rating means "consumed" for presentation only (no `watched=true` inferred from a rating), explicit `false` plus a rating keeps both facts, conflict, partial or unavailable is never presented as reliably NEW, [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) U1 and X4 unchanged. This direction is not a production GO.

## Decision

### 1. Domain boundary

Personal owns exactly: the **rating** fact, the **watched** fact, the **Diary viewing** entries, the **rating history** and provenance, the **scan floors**, the **historical source observations and lineage**, and the **control state** of the writers that produce them. It does **not** own Watchlist membership (ADR 0186), Started marks, owner reviews, Film identity (ADR 0241), Predictions (ADR 0245), availability or Events. A rating never establishes Film identity; Personal never mints a Film.

### 2. Target model (illustrative names; no SQL number is reserved)

| Entity | Key | Content | Mutability |
| --- | --- | --- | --- |
| current fact | `(film_id, kind)`, kind `rating` or `watched` | typed value (rating: half-star or explicit none; watched: true or false), `observed_at`, `source`, `source_ref`, `source_key`, `ingested_at` (nullable; diary only), `observation_id`, `effective_on`, `rev` | replaced only by the one fact writer when the retained comparator says the observation is greater than the **effective state** |
| scan floor | `(film_id, kind)` | the **full observation** a complete films-list scan makes of the film: value, `observed_at`, `source`, `source_ref`/`scan_id`, `observation_id` | replaced only by a newer complete scan; an absent film's floor is carried into its fact through the fact writer (history included) before it is replaced (ADR 0024 decision 4) |
| rating history | append-only | `event_id`, immutable `origin_film_id`, current holder `film_id`, `entry_kind` (`first_observed`, `changed`, legacy `rolled_back`), `occurrence`, `recorded_at`, value, `observed_at`, `source`, `source_ref`, `observation_id`, previous value, observed time, source and observation id | content and provenance never change; the holder `film_id` changes only through a ledgered reassignment (decision 11) |
| viewing | `(film_id, viewing_key)` | watched date, rating at entry, rewatch flag, certainty | upserted by the Diary page writer by stable key; same-day rows without an id collapse to one entry |
| source observation | `(source_key, kind, observation_id)` | claimed external id (indexed while open), status `pending`, `conflict`, `attributed`, `duplicate` or `excluded` (with reason), manifest id | evidence; never read as a fact until attributed |
| lineage | `legacy_key → film_id` | legacy `tmdb-<n>` or `lb-<lid>` key, manifest id | historical reference only |
| reassignment ledger and displaced rows | per merge or split | holders, moved items with their `rev`, displaced rows | audited ownership changes |
| control rows | per concern | sync mode, run lease, rated-candidate state, diary-identity entries, removal lookups, import chunk state, operation history, receipts | as today, relational |

Rating history stays **rating-only**, as in the current store: a watched-transition history is not introduced here (it would be a new product capability, not decided). "Unknown" is the absence of a fact row; a rating row with a NULL value is the explicit "owner cleared / no rating"; a watched row exists only as `true` or `false`, and **no path writes `false` except the owner watched mark** (unchanged). `effectiveOn` is stored and never compared.

### 3. The one fact writer: effective-state precedence, atomic history, replay idempotence

One writer per fact kind reads the stored fact and the floor of that `(film_id, kind)`, evaluates the **retained comparator code** (`compareObservations`, `diaryReadOrder`, `greater`, `applyObservation` carried over as is: `observedAt` → source rank owner 4 > films list 3 > film page = watchlist 2 > export = diary 1 → diary `ingestedAt` only when both are diary, a diary observation with `ingestedAt` beating one without, two without falling to `observationId` → `observationId`) against the **effective state** `greater(stored, floor)`, and commits **one batch** that is guarded by the stored row's `rev`, the floor's observation id and the stage guards of decision 6. Ordering rules preserved exactly:

- an incoming observation whose id equals the effective observation's id is a no-op **before** the tie-break (so a reread of the same observation with a later `ingestedAt` changes nothing); an incoming observation older than the effective state (including the floor) is `older` and writes nothing; a same-value observation that does not beat the stored one is unchanged;
- a greater observation replaces the stored fact; a history entry is appended in the same batch only when the effective value changes (`changed`, previous value, observed time, source and observation taken from the **effective** state, so a change against a floor names the floor) or on the first observation (`first_observed`); a same-value newer reread replaces the observation and appends nothing; A→B→A appends a new `changed` entry;
- source-specific proof rules stay with the writers that produce each observation (owner rating and watched mark; Diary: `watched:true` and a numeric rating only, never null or false; film page; export; scan), unchanged; absence from a scan is not an observation;
- historical `rolled_back` entries (read-only legacy) and repeated occurrences of one observation are imported with their `occurrence` index so identity `(origin, kind, observation_id, occurrence)` makes re-import idempotent.

**Effective state is materialized, not only computed.** Invariant: every floor row has a fact row for the same `(film_id, kind)` that is **not older** than it (`compare(fact, floor) ≥ 0`); a floor is ordering and provenance evidence, never the only place a value lives, so the read of decision 5 needs the fact row alone. Floor publication (the baseline conversion of existing floors and the contract of any future scan writer) therefore goes through this same writer with one exact exception to the equal-id no-op: the floor being published is the **incoming** observation and is decided against the **stored fact only**, because compared with an effective state that already contains it the retained equal-id rule would silently skip it. In one batch guarded by the fact `rev` and the floor observation id it (a) applies the observation to the fact (replace with history if greater, otherwise `unchanged` or `older`), and (b) upserts the floor row, keeping the scan id as provenance. A carry of an absent film's floor is the same call and is `unchanged` when already materialized, so absence from a scan loses nothing. A floor that names no attributable Film stays a `pending` source observation and its Film partial. The baseline manifest ships a **parity checker** (count of floor rows whose fact is missing or older; it must be zero before the Stage A flip). Floor-only, newer-than-fact, explicit-null, carry no-op and baseline-parity cases are harness S08 to S10.

A concurrent writer or a moved floor refuses the batch by the guard, and the retry decides again on the new effective state (bounded, as today's five CAS attempts). The comparator is therefore the code that is proven today; the harness proves the storage and guard mechanics around it, including the floor-only and older-than-floor cases ([evidence §8](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md)).

### 4. Identity: `film.id` at write via ADR 0241, no second resolver

Every writer obtains `film.id` from the Film domain's admission contract (ADR 0241) before writing. There is no resolver, mint, title inference or read-time attribution inside Personal. An observation whose identity is not yet attributable is recorded as a `pending` or `conflict` **source observation**, is never read by film-keyed readers, and is attributed by an admission outcome when one exists; a temporary failure or unresolved conflict never creates another Film. `links.json` stops being an identity index; its verified claims are the Film domain's typed external-id state and the legacy alias becomes a lineage row.

### 5. Read contract (three-valued, bounded, with coverage)

Readers use indexed point, batch (`film_id IN (…)`, bounded by the caller's candidate set) or keyset reads over the primary key; there is no whole-collection read, blanket JSON table, overlay scan or global cap standing in for an index. The Film-level read returns `watched: true | false | unknown`, `rating: {state: known | none | unknown}`, `consumed` (watched true OR a known non-null rating, presentation only; a rating never produces `watched = true`; an explicit `false` with a rating keeps both), and a **coverage** state:

- `complete` only when the stage marker is open at its flip generation **and** no open (`pending` or `conflict`) source observation names an external id of this Film (an indexed lookup by the Film's verified external ids in the Film domain's table) **and**, for viewings, the Diary stage is open;
- `partial` (reason `open_source_observation`, or the retained `history_migration_pending` of ADR 0216 until the Diary stage is open), `conflict`, or `unavailable` (typed reason) otherwise.

Coverage is **never inferred from the absence of a row**. A `firstWatchCandidate` is derived, never stored: coverage `complete` and not consumed. It is not `watched=false`, and an explicit `watched=false`, an explicit `none` rating and a known rating with `false` are each reported as such. Predictions do not depend on any Personal eligibility or freshness fact (ADR 0245 U1 and X4 unchanged).

### 6. D1 = B: stages derived from the writer, guard and transaction matrix

The cut points follow where today's code ends a batch **and** which guards ride in it ([evidence §3](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md)): cut only where the code already commits separately; never where a CHECK-tripping guard, a marker assertion or the fact batch's own guards ride together. The count and order are the design's current derivation, are provisional, and **must be merged** if a cut cannot be made safe; no number of stages is prescribed.

**6.1 Stages**

| Stage | Contents | Why a unit |
| --- | --- | --- |
| **A. Facts core** | links → lineage, fact records, floors, rating history, `ratings_view`, conflicts, the owner rating and watched writers, the Diary and baseline fact steps, the `scan_facts` Watchlist effect (retires only after the S5a handoff, see 6.2; the Film-domain `retention` effect is untouched), and the consumer predicates of decision 7 | the fact batch is the one proven atomic unit (record + view rows); readers must move with writers (no dual-read) |
| **B. Diary history, cursor and removal queue** | `diary/history.json`, `diary/state.json`, `removal-rating-lookups.json` | separate commits today, ordered history → facts → cursor, cursor last |
| **C. Control and import documents** | diary-identity (reservation), rated candidates, chunk intent/receipt/candidates, manifest, run, executor, orchestration | the reservation guard reads these rows inside fact batches; terminal dispositions carry guards |

**6.2 Mixed-stage routing** (each cell is the one authority in that state; "doc" is `ratings_document`, "rows" the new tables)

| Writer or reader | Guards in its batch | Before A | A flipped (B, C doc) | A+B flipped (C doc) | All flipped |
| --- | --- | --- | --- | --- | --- |
| Owner rating and watched mark | stage marker; compat generation bump (6.3) | doc | rows | rows | rows |
| Diary page: history merge → plan (`run.json`) → facts → identity and bridge → removal resolve → checkpoint → cursor | `fencedEnv` sync-epoch guard on every step; `effectGuard` reservation on the identity effect and the fact steps it owns; stage marker | all doc | facts rows; history, cursor, queue, identity, run doc | facts, history, cursor, queue rows; identity, run doc | all rows |
| Watchlist `scan_facts` | Watchlist ledger statements (unchanged); Personal fact batch guards | doc facts | unchanged until the S5a handoff: its fact writes keep their Personal authority (rows after A flips) because the Diary identity check needs `own.factKey` and the effect is drained before admission (`src/letterboxd-sync-watchlist.js:120`, `src/letterboxd-diary-identity.js:463`) | same | retires only when S5a (AIR-826) delivers LID-first Watchlist adoption that removes that prerequisite and the pre-admission `drainEffects(only: ['scan_facts'])`; proof is a drained, empty effect queue plus the absence of any reader of its writes |
| Watchlist `retention` (rated-admission producer, ADR 0086 and 0173) | Film-domain `film_retention`, scan watermark and durable cursor (unchanged) | Film domain | Film domain, **not touched by any Personal stage and not consumed as ever-listed evidence (7.1)** | same | same |
| Watchlist `removal_enqueue` | membership and ledger statements; supersede commit | doc queue | doc queue | rows | rows |
| Archive baseline per-item facts and links | `admissionGuards` (Film-domain operation history and owned-attempt deadline, relational already), stage marker | doc | rows (guards ported unchanged) | rows | rows |
| Archive terminal disposition (receipt, candidate state, manifest, history guard) | marker, manifest assertion, operation-history guard (ADR 0222) | doc | doc (still its own batch) | doc | rows |
| Admission link effects | `admissionGuards`, epoch fence | claims in Film domain; fact keyed by `film.id` | same | same | same |

Rules that make the table safe: (a) every guard shape the legacy builder accepts today (`effectGuard` reservation SQL, `admissionGuards`, the sync-epoch guard, the executor fence) is accepted by the new fact batch builder in the same exact shapes, so **atomic guards survive a flip** (the reservation guard reads the diary-identity document rows until Stage C flips it, then the new rows, through one predicate shipped inert earlier); (b) **old-writer exclusion by a slice fence shipped before the flip**: the legacy writers of a slice carry an extra guard that passes while the slice is not open and is refused after its flip, so a stale legacy writer cannot reopen against retired keys, and the other slices stay writable (harness S14); (c) a stale marker generation, sync epoch or legacy generation refuses the whole batch (harness S12); (d) a cross-stage adapter exists only to route a writer or reader by the one authority that the marker names, has a named exit (the flip of the stage it waits for), and is never a fallback read.

**6.3 The legacy generation is kept while consumers pin it.** `ratings_domain_authority.generation` is read and asserted by: the canonical claim write (`src/canonical-letterboxd-claim.js:142`, `src/letterboxd-claim-backfill.js:65`, `scripts/letterboxd-claim-historical-production.mjs:288`), the Film aggregate head and after probes (`src/film-aggregate.js:133`, `:149`, a consistency token over a multi-statement read), the status and combined-fence expressions (`src/worker.js:2826`, `:2859`), the ZIP preview fence (`src/ratings-d1.js:140`) and operator tools. Stage A therefore keeps a **compat generation bump** in the same batch as every new fact write, so those consumers keep their pin semantics (a spurious refusal is safe), and each consumer has its own exit: the claim planner moves to read lineage and Film claims (it also leaves the `ratings_view` `fact_key` predicate), the aggregate reads Personal rows in one D1 batch, the status and ZIP paths read the new marker and rows. The compat bump retires with the last of them; per-row `rev` is the writer's own guard from the start, and the old control generation is preserved for as long as a consumer needs it.

**6.4 What every stage defines and proves before its flip.** The old and new authority table (6.2); the sole writer per state; read routing; the bounded adapter and its exit (6.2 d); a baseline manifest with digest and coverage; delta capture and deterministic catch-up; the old-writer drain and the slice fence (6.2 b); exact parity under the fence; an atomic marker flip (one fenced batch, following the [ADR 0222 template](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md#6-the-adr-0222-cutover-mechanism-as-a-template), whose case-specific parts are not copied); a rollback floor before the flip and **roll-forward only** after it; the phase-gate evidence; **natural acceptance** (an observed natural run of each writer on the new authority); and the retirement of everything the stage replaces. A stage does not complete without retirement.

### 7. Consumers: before and after (D3 = A)

Personal contributes only the terms `consumed` and `coverage` below. **Every other term is preserved verbatim**: Watchlist membership, the programme and availability window, freshness and the strong-prediction threshold, title exclusion, `catalogOnly`, Started marks. NEW keeps its current meaning ("outside the Watchlist, not a new release": `catalogBadge` also requires `catalogOnly`).

| Surface (anchor) | Personal terms before | Personal terms after | Preserved, unchanged |
| --- | --- | --- | --- |
| Main viewing filter «Новые/Пересмотр» (`public/app.js:1066`) | «Новые» = no rating (watched ignored, unknown arrives as null so counts as new); «Пересмотр» = rating | «Новые» = coverage complete and not consumed; «Пересмотр» = consumed; a film that is unknown, partial, conflict or unavailable is in neither and remains under "all" (no unknown badge or filter) | search, facet and execution filters |
| NEW badge (`public/app.js:1530`, `catalogIsDiscoveryNew`) | unknown flags only on the inert aggregate path; unknown = missing = NEW | NEW only when coverage is complete and not consumed | `catalogOnly`, outside the Watchlist, not a release |
| Finds client (`findsEligible`, `:1850`) | drops a film with a non-null rating; `watched` not read | drops a consumed film; an unproved read is not offered as reliably new | started marks, Watchlist identities, strong prediction, availability and period |
| Finds server (`src/worker.js:353-499`) | `catalogConsumed(item)` (watched or rating), `catalogWatchlistFact(item)` (a Watchlist fact of **either value** excludes), consumed TMDB bridge; ratings held ⇒ route 502 | consumed from indexed Personal rows by `film.id`; the Watchlist exclusion is computed from the **Watchlist authority** (current membership and its change history), see 7.1; Personal unavailable ⇒ the route stays fail-closed with a typed 503 exactly as today (a different degradation is a product decision not taken here) | programme and Watchlist exclusion sets, freshness, shows window, title exclusion |
| Similar films (`:1924`) | rewatch = watched or rating | rewatch = consumed | ranking |
| Film Page API (`src/worker.js:541-566`) | `watched:false` emitted for missing | `watched` true, false or unknown; rating known, none or unknown; coverage; refusal stays a typed 503 | all non-Personal sections |
| `/api/enrichment/view` (`src/enrichment.js:4582`) | unknown rating and known-unrated both null | distinct states | prediction fields |
| Footer `newUnseen` (`src/enrichment.js:1955`) | not listed, not watched, not rated, fresh strong prediction; unreadable ⇒ `{state:'unknown'}` | the same, counting only films whose coverage is complete; unreadable ⇒ `{state:'unknown'}` as today | verified-catalog scope, freshness, threshold |
| Prediction queue rebuild (`src/enrichment.js:1654`) | reads the whole view although it uses no personal field; throws when held or over 20 000 | no Personal read | queue rules (ADR 0245) |
| Diagnostics freeze, `FilmAggregate`, Events removal rating | collapse unknown to unrated; aggregate three-valued but inert; removal rating confirmed half-star only | three-valued everywhere; removal rating unchanged | Events contract |
| Taste profile, Admin, rewatch | no Worker taste-profile code reads Personal facts (grep of `src` at the pinned commit); Admin reads the archive evidence, not live facts; rewatch is Main «Пересмотр» and Similar | unchanged apart from the shared `consumed` definition | |

**7.1 The Watchlist exclusion of Finds without a Personal watchlist fact.** `ratings_view.watchlist` and the legacy `watchlist` fact values are not an authority. No existing mechanism is itself a durable, product-owned "ever listed" fact: the change journal and snapshot rows are deleted by `pruneSnapshots` (`src/watchlist-d1.js`); `film_retention` is a **current-state record behind a scan watermark** (ADR 0173 decisions 2, 4 and 5: `retentionPlanFromRow` returns stale or no-op for an observation older than the newest admitted scan, `retainFilm` rechecks the watermark in its batch, so a historical observation is legitimately refused, which is the normal case for old history) and its effect returns a terminal `writer_closed` receipt without writing (`src/letterboxd-sync-effects.js`); and `watchlist_admission_pending` is durable (never deleted; `publishSnapshot` inserts every added LID in the promotion batch; settle, dismiss and supersede change its state only) but ADR 0241 classifies it as **source work state**, so Finds must not depend on that queue, and its `first_seen_*` and `updated_at` fields are mutable (a superseded entry is reopened with a new first-seen) and cannot serve as a timestamp. Retention is **neither consumed nor changed** here.

Historical "ever listed" is a separate, non-state fact: **Watchlist listing evidence**, owned by the Watchlist domain (ADR 0186), one set-once row per **raw source key** (`letterboxd:<lid>`; a legacy fact keyed only by TMDB id is keyed `tmdb:<n>`, and a legacy key that resolves to neither is excluded with its reason in the accounting), independent of Film existence or attribution. Columns: the key, a **witness kind** (`publication`, `retained_member`, `legacy_fact`, `ledger`), a `witnessed_at` that **may be unknown (NULL)**, and a source reference. `INSERT OR IGNORE` records the **first recorded witness, not a chronological minimum**, and the contract says so: the time is that witness's own observed time, never invented, never taken from the ledger's mutable fields; where a witness with a real time is available it is written first, and a ledger-only id keeps an explicit unknown time with its provenance.

- **Capture (writer).** The existing Watchlist promotion batch gains **one set-based statement** `INSERT OR IGNORE … SELECT` over the attempt's staged members (not a per-member remote loop) and a `captured_through` update, guarded by the capability generation exactly as the batch already guards the ADR 0203 membership marker and the discovery-wake capability (an exact catalogue read, an absent-guard re-asserted inside the batch, the existing authority generation and pointer CAS on `(version, revision)`). The unchanged ordered list still writes nothing. A stale publisher fails the pointer CAS and writes no evidence; a lost response is resolved by the existing `classifyPublish` readback, never re-executed. No retention writer, Film attribution or effect drain is involved, so a `writer_closed` retention or an unresolved id cannot lose evidence.
- **Seed (one time, create-only, set-based, bounded by the pinned pointer version).** From every durable witness, written in this order so a real time is kept when one exists: legacy `watchlist` facts (keyed by their raw source key, with the fact's own observed time), the members of every **still-retained** promoted snapshot (with that snapshot's `observed_at`), the current pointer's members, and finally **every `watchlist_admission_pending` row of any state** (resolved, superseded, terminal and pending) with an unknown time. The ledger is read **only by this seed**, never at runtime. Prehistory that none of these witnesses (a film listed and removed before the ledger or the Personal store recorded it) is genuinely unknown and is counted as such, not guessed.
- **Activation, catch-up and seal (before the Stage A flip, in this order).** (1) deploy the dormant writer (an absent capability is the legacy effect set, as for the discovery wake); (2) apply the table and a marker row in mode `capture` recording `captured_through` = the pinned pointer version, so capture starts with no gap after that version; (3) run the seed; (4) **catch-up**: any publication by an old-code writer between activation and now leaves `captured_through` behind the pointer, and the catch-up re-seeds the retained members and the ledger above `captured_through` and advances it under the pinned pointer; (5) **seal**: one fenced batch that requires `captured_through` = the pointer version **and** a **keyed parity** of zero, where the parity is every ledger LID, every member LID of every retained snapshot and of the pointer snapshot, and every legacy watchlist fact key, **without a join through `film_external_id`** (so an unresolved current member is counted), and then flips the marker to `sealed` and bumps its generation. The parity is a standing check, not a one-off, and the accounting identity is input = seeded + duplicate + excluded (with reason) + unknown prehistory.
- **Reader.** Finds reads evidence only after the seal and **only at the Stage A flip generation**; before that it keeps its legacy predicate (one authority at a time). A missing table, an unreadable catalogue or an unsealed marker is typed `unavailable`, which keeps today's fail-closed Finds behavior; it is **never read as an empty evidence set**. The predicate is one indexed lookup by the Film's verified external ids (`film_external_id` by key) against evidence, with no Film created and no Personal row; a Film admitted later with the verified claim is covered with no further write. By the capture and seal invariant every member of the pointer snapshot has evidence, so current membership needs no second read.
- **Amendment.** This is an **additive amendment of ADR 0186** (one Watchlist-domain evidence table, one capability marker and one statement in the existing promotion batch); ADR 0086 and 0173 are unchanged and not bypassed. It needs the ADR-specific owner decision at Acceptance with the rest of this ADR (the owner has supported it in principle), and is named in the map of decision 13. Rejected: widening `film_retention` or resetting its watermark (breaks ADR 0173 decisions 2, 4 and 5), keeping the journal longer (a second mutable history with its own retention rule), reading the admission ledger at runtime (a permanent dependency on source work state), a Personal copy (a second membership authority).

Fixtures: a historical observation older than a nonzero retention watermark; a post-seal add, remove and prune with the retention writer closed, a stale publisher, a lost response and a later re-add; a departed id known only to the ledger, an unresolved current member with no Film, an unknown time and a superseded ledger entry (the naive two-set parity reports a false zero where the keyed parity does not); activation with an old-code publication in between, refusal of the seal until the catch-up, and an absent or unsealed capability as `unavailable` (harness S23 to S26). The harness models the **design** of capture, seed, catch-up and seal on stand-in tables; it does not exercise the production publisher, its CAS or `classifyPublish`, which are named here, not proven.

### 8. Rewatch and Diary viewings

Viewings are keyed rows. A Diary page upserts the viewings it read; **facts are written through the one fact writer, not derived from viewing rows** (today's history argument of `ratingEvidence` is unused; this is preserved). A rewatch is a second viewing of one Film; Film Page history reads viewings by `film_id` through the date index. The Diary cursor commits last and only after the facts of its page.

### 9. R2 and retirement

R2 holds only immutable raw evidence and justified idempotency artifacts. Decisions: **keep** the raw archive evidence and the frozen `verified-films.json`; **keep with a stated retention rule** (a delivery obligation, none exists today) the owner-action receipts under `admin/actions/letterboxd_*`; **retire** the import registry, the slot Event patches that duplicate a rating, `enrichment/films/*/actual.json` reads and the remaining R2 fallbacks once Stage C proves no reader. No new scheduler, queue, mirror or compatibility reader. Retired at the exit of the stage that replaces them: the `ratings_document` Personal keys, `ratings_view`, migration 0055's index, `links.json` as an index, `conflicts.json` (write-only), `ratings/migration.json` (dead), the `applyFilmsListScan` writer (no production caller; existing floors migrate as data and the scan-replacement carry of decision 2 is the contract of any future scan writer), `listDocuments` (test-only), schema v1 `actual_rating`, `ratings-seed.js`, the `scan_facts` effect type (only after the S5a handoff and drain of 6.2; the Film-domain `retention` effect and `film_retention` are neither retired nor consumed as evidence by this ADR), and the compat generation bump (6.3).

### 10. Terminal disposition, replay and attempt accounting

Two distinct atomic units are retained, **not merged**:

1. **Terminal disposition of one candidate** ([ADR 0207, 0222, 0227](0222-letterboxd-import-coordination-documents-in-d1.md)): the candidate's terminal state, the marker and manifest assertions and the operation-history assertion commit in one batch; a stale operation history refuses all of it and a replay after commit is refused (harness S15).
2. **The preceding irreversible effects** (the per-item fact write by observation id, an admission or link effect) are **separate, idempotent and replayed from intent**; they are never claimed atomic with the terminal receipt. The baseline chunk receipt asserts its items rather than containing them: a receipt that claims an unwritten item is refused whole (harness S16). No new cross-effect transaction is introduced.

Attempt budgets are **unchanged** and are not re-derived from upstream answers: Diary identity 6 and rated candidate 6 charge only a `gone` or `definite` upstream answer (transient answers cost nothing), the canonical receipt's 5 counts D1 write attempts, removal lookup 3, membership effect 6, handoff 12, slot 5 consecutive and 12 total. These are retained by keeping their code paths; the harness does not exercise them.

### 11. Historical reconciliation, reversible merge and split

Baseline conversion walks stable source identities (fact keys, links aliases, import observation ids), collapses aliases of one Film **without losing** a source, invents no identity, and consumes ADR 0241 S9/S10 outcomes for identity. The manifest accounts for every input: **input = attributed + duplicate + pending/conflict + excluded (with reason)**; an incomplete or inconsistent manifest fails closed.

- **Duplicate versus conflicting same-source history.** The same `(source_key, kind, observation_id)` is a **duplicate** and collapses (counted, never lost). Distinct observation ids are **not** a conflict merely because the source key and instant match: the comparator orders them, so a Diary correction read later (greater `ingestedAt`, same watched date, including one observation with a read time against one without, which ADR 0067 orders below it, in either arrival order), a changed rating, or a same-date re-entry are valid observations that follow decision 3 (fact and history change, coverage stays `complete`). A **conflict** is contradictory values for **one immutable source record** (the same source, source reference, fact kind and observed time) with no distinguishing read time to order them (for example one archive row carrying two values, or two Diary rows that both lack `ingestedAt`): both are held as `conflict`, the conflicting value never reaches the writer, no winner is guessed, and the Film's coverage becomes `conflict`. The classification is by rule, not by hand label (harness S20). History entries keep the repeated-occurrence identity of decision 3.
- **Immutable provenance versus ownership.** History content, `event_id` and `origin_film_id` never change; only the holder `film_id` changes, and only together with a `personal_reassignment_item` ledger row naming the event, the from and to Films (enforced in the schema, harness S17). A reassignment moves facts, floors, history holders, viewings, lineage, source observations and corrections, and records every displaced row and the moved fact's `rev`.
- **Split** restores exactly the ledger's items and **respects post-merge writes**: a later write of the surviving Film is kept, the other Film's displaced rows return, and a post-merge write whose source identity belongs to the moved Film **fails closed** (`needs_owner`) rather than being guessed (harness S18, S19).
- Unattributed rows stay `pending`; a Film with a pending observation is `partial`, not new. S9/S10 reduce that population; they are **not** a hard prerequisite of a flip (a pending row is a legal accounted state), but the owner chooses whether to wait for them when the measured pending set is material.

### 12. Interfaces and held work

AIR-826/827/828 are S5a, S5b and S5c of ADR 0241 (LID-first adoption of Watchlist, Diary and the rated archive). **Real prerequisite**: a Personal writer is **activated** for a source only after that source's S5 adoption provides its `film.id` at write; offline fixtures, schema and readers do not wait for it. S6 (inferred candidates) coordinates with Stage C; S9 and S10 are consumed for the data apply, not for offline preparation. Independent, and **no new permanent prerequisite is created for them**: search and read (ADR 0243), enrichment (ADR 0244), Predictions (ADR 0245), Events (ADR 0240), Person (ADR 0236), AIR-623. **Recommendation only** for the held [AIR-649](https://trello.com/c/AmxRHJOS) and [AIR-651](https://trello.com/c/qOmC8529): AIR-651's history-on-demand reads the Diary viewings of Stage B and should be re-scoped to that table after Stage B rather than extend the document read; AIR-649's rating-coverage concern disappears once coverage is a property of the fact rows (decision 5). Neither disposition is decided here.

### 13. Retain, amend or supersede map

| ADR | Disposition | What |
| --- | --- | --- |
| [0023](0023-letterboxd-user-facts.md) | **Retain** decisions 1 to 7 (semantics, comparator, history, `effectiveOn`, three states); **amend** the storage clauses | the document-per-film record and alias-key storage are superseded by the relational model |
| [0024](0024-letterboxd-scan-summary.md), [0067](0067-diary-recent-window.md) | **Retain** | 0024: a complete scan is one summary and the effective state is the greater of the record and the summary (the floor), absent films are carried; 0067: tie-break, recent window, same-day rules; only history storage moves (Stage B) |
| [0084](0084-d1-authoritative-ratings.md), [0162](0162-d1-only-authority-retire-rollback-toolchain.md) | **Retain** the marker and fence principle and the no-R2-rollback rule; **supersede in part** the whole-document store | the old generation is kept for its consumers until their exits (6.3) |
| [0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) | **Retain** | membership stays outside Personal; `scan_facts` keeps writing Personal facts until the S5a handoff of 6.2, then retires; **amend additively**: Watchlist listing evidence (one set-once table, one capability marker, one set-based statement in the existing promotion batch, 7.1) |
| [0086](0086-durable-watchlist-film-retention.md), [0173](0173-watchlist-retention-observed-at-is-state-start.md) | **Retain** unchanged | `film_retention` stays a current-state record behind its watermark; no Personal stage writes, consumes or retires it, and it is not ever-listed evidence (7.1) |
| [0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [0222](0222-letterboxd-import-coordination-documents-in-d1.md), [0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) | **Retain** atomic terminal disposition, history assertion, guards and the cutover template; **amend** the documents-in-D1 storage | candidates and chunk state become rows (Stage C) |
| [0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) | **Retain** decision 5; its Personal section becomes the production read | the inert seam is activated by Stage A |
| [0221](0221-shared-letterboxd-check-state-in-one-document.md) | **Retain** reservation ownership; **amend** the single-document storage | rows with a direct reservation predicate |
| [0237](0237-d1-native-target-architecture.md), [0240](0240-events-are-d1-owned-relational-facts.md), [0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), [0243](0243-canonical-film-search-and-read-contract.md), [0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), [0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) | **Retain** unchanged | Personal consumes them and changes none |

Each affected record gets an `Amended by ADR 0246` cross-reference only on Acceptance, without rewriting history.

### 14. Delivery graph: inert work, owner-gated operations, natural acceptance, retirement

Independently deliverable **inert** work (no activation, no data write, no schema apply; ordinary review and routine delivery after Acceptance):

- **I1** schema, retained comparator module, fact writer and typed reader, dormant, with the fixtures of the scenario matrix;
- **I2** consumer predicate changes and the typed three-valued API, dormant behind the stage marker routing (no dual-read: a consumer reads the one authority the marker names);
- **I3** baseline dry run: a read-only, manifest-bound tool over stored documents and Film-domain claims, producing the accounting of decision 11, the floor parity count of decision 3 and the listing-evidence gap sets of 7.1 (legacy facts and current members without evidence); it needs no admission stage and no S9/S10;
- **I4** Diary viewings and history writer (Stage B), dormant;
- **I5a** the shared guard prerequisite: the ported guard shapes (reservation, `admissionGuards`, sync-epoch, executor fence) in the new batch builder, the slice fence on the legacy writers, and the schema readiness of Stage B and C rows that the guards read. It is a **prerequisite of Stage A activation**, because a Stage A fact batch must carry every guard today's batch carries;
- **I7** the Watchlist listing evidence table, its capability marker and the set-based statement in the promotion batch (7.1), dormant until the ADR 0186 amendment is accepted, with the seed, catch-up and seal tooling; a **prerequisite of Stage A activation**, because the Finds predicate depends on a sealed evidence set;
- **I5b** control-state tables of Stage C (diary-identity reservation, candidates, chunk state);
- **I6a** the consumer exits needed **before Stage A**: the claim planner predicate (reads lineage and Film claims, not the `ratings_view` `fact_key` index) and the aggregate read from Personal rows;
- **I6b** the exits needed **before the compat bump retires**: status and combined-fence expressions, the ZIP preview fence, and operator tools (6.3).

**Owner-gated operations** (each its own approval; none is authorized by this ADR): **G1** schema apply; **G2** create-only baseline import from a frozen inventory; **G3** delta catch-up, old-writer drain, exact parity and the atomic flip, per stage; **G4** natural acceptance of each writer on the new authority; **G5** retirement of the stage's old readers, adapters and documents.

```mermaid
flowchart TD
  I1[I1 schema, comparator, fact writer, reader: inert] --> I2[I2 consumers and API behind marker routing: inert]
  I1 --> I3[I3 baseline dry run, read-only]
  I1 --> I4[I4 Diary viewings and history writer: inert]
  I1 --> I5a[I5a shared guards, slice fence, B and C schema readiness: inert]
  I1 --> I5b[I5b Stage C control tables: inert]
  I1 --> I7[I7 Watchlist listing evidence: inert]
  I1 --> I6a[I6a claim planner and aggregate exits: inert]
  I1 --> I6b[I6b status, ZIP fence, operator exits: inert]
  I2 --> GA
  I3 --> GA
  I6a --> GA
  I5a --> GA
  I7 --> GA
  S5[ADR 0241 S5a/S5b/S5c: film.id at write per source] --> GA
  GA[Stage A activation: G1 apply, G2 import, G3 catch-up and flip] --> NA[G4 natural acceptance]
  NA --> RA[G5 retire A: view, links index, conflicts, scan_facts after S5a]
  GA --> GB[Stage B activation: G2, G3]
  I4 --> GB
  GB --> NB[G4] --> RB[G5 retire B: history and queue documents]
  GA --> GC[Stage C activation: G2, G3]
  I5b --> GC
  I5a --> GC
  S6[ADR 0241 S6: inferred candidates] --> GC
  GC --> NC[G4] --> RC[G5 retire C: documents, R2 readers, receipt rule]
  RA --> Z[Retire ratings_document Personal keys and the compat bump]
  RB --> Z
  RC --> Z
  I6b --> Z
```

Real prerequisites: Stage A activation needs the S5 adoption of each source it serves (a writer without `film.id` at write is not activated), the guard prerequisite I5a, the Watchlist listing evidence I7 and the consumer exits I6a; the compat bump retires only after I6b and the three retirements; Stage B and C need Stage A's marker but not each other; S9 and S10 improve the pending population and are not gates. Every stage ends in natural acceptance and then retirement with an explicit exit for each bounded adapter, old reader and the compat bump; Search, Predictions and Enrichment gain no new prerequisite.

## Alternatives considered

- **Keep the document store, only add `film.id` keys** — rejected: retains whole-document reads, the single-row serialization and the 20 000-row ceiling.
- **One big-bang cutover** — rejected by the owner (D1 = B): the cut set is not atomic (decision 6).
- **Store every reread as a history event** — rejected by the owner (D2).
- **Infer `watched = true` from a rating** — rejected (D3).
- **A global "unknown" badge or filter** — rejected (D3 = A).
- **Lazy dual-read during migration** — rejected (D1 = B): two authorities for one fact.
- **Reimplement the comparator in SQL** — not chosen: the retained JS comparator plus a `rev`-and-floor-guarded batch keeps the proven ordering code and its tests; SQL-side ordering was an earlier harness variant and is dropped.
- **A Personal watchlist fact for Finds** — rejected: it would keep a second Watchlist authority (decision 7.1).

## Consequences

- Per-Film reads and writes become indexed and independent; the overlay ceiling and the unrelated-outage coupling (Finds, queue rebuild) disappear; the shared-row serialization disappears **once the compat generation bump retires**, not before.
- New complexity: staged cutovers with their own parity, fence and retirement; a baseline accounting identity; a slice fence on legacy writers; consumer changes visible to the owner (decision 7).
- Risks: unmeasured production cardinalities and D1 batch limits; the keyed listing-evidence parity and seed accounting of 7.1; D1 batch statement bounds for a chunked disposition.
- Compatibility: ADR 0245 U1 and X4 unchanged; the Film Page API gains explicit three-valued fields and coverage.

## Recovery and migration boundary

Before a stage's marker flips it is reversible (create-only import, rollback floor). After the flip there is **no rollback, only roll-forward**. Nothing here is authorized: no flag, Task, data write, schema apply, import, backfill, cutover or implementation PR. Each stage activation (G1 to G5) is a separate owner-approved plan, and Acceptance of this ADR authorizes only the inert implementation of its agreed scope (I1 to I6).

## Evidence

- **Original decision:** not decided; concept direction [Trello 6b14800c33574ec027bab5d2](https://trello.com/c/cBHFpMrP#comment-6b14800c33574ec027bab5d2).
- **Implementation:** none.
- **Dated verification:** [AIR-829 inventory and offline feasibility, 2026-12-05](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md). **Run for this change:** the synthetic harness (26 scenarios PASS, per-Film reads indexed; Node 22); the repository documentation checks (documentation governance, timeless documentation, migration index docs); the pre-push full suite (39 self-contained files, docs-only change, no code edited); GitHub-rendered Mermaid QA on the exact HEAD (recorded in the PR). **Not run, planned:** consumer fixtures of decision 7, stage parity and drain tests, concurrent-writer tests on separate connections, D1 batch-limit measurement, read-only production cardinality counts. The harness proves the relational mechanics around the retained comparator; it does not prove production sizes, D1 limits or consumer behavior.
- **Uncertainty:** live marker values, sizes and counts; the keyed listing-evidence parity and seed accounting of 7.1; AIR-749 rows L4, L5, L8 undefined in the audit; files not read (`upstream-cooldown.js`, `watchlist-membership.js`, `watchlist-cutover.js`, `identity-work.js` beyond routing, the rated-admission domain module); whether any producer of the films-list scan exists outside the repository.

## Follow-ups

Implementation cards are created only after Acceptance and are not listed here. Held: AIR-649, AIR-651 (decision 12). Documentation to update on Acceptance: [persistence and migration](../architecture/persistence-and-migration.md#personal-facts-actual-storage-versus-the-proposed-target), [Letterboxd user facts reference](../reference/integrations/letterboxd-user-facts.md), the ADR registry.
