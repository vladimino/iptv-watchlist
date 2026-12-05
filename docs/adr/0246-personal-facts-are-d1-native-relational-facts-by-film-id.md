# ADR 0246: Personal facts (rating, watched, Diary viewings) are D1-native relational facts keyed by `film.id`, with append-only provenance history, evidence-accounted historical reconciliation, a three-valued read contract, and retirement of the whole-document Personal store

**Status:** Proposed  
**Original decision date:** not decided (design only; the owner's concept direction is recorded below and is not ADR acceptance)  
**Recorded at:** 2026-12-05, design pinned to `main` `6ae7759` (rebased onto the later `main` before review; no Personal path changed)  
**Approval source:** not documented (the ADR-specific Product Owner decision is recorded by the Controller on the PR; it does not exist yet). Concept direction only: [owner concept direction, AIR-829](https://trello.com/c/cBHFpMrP#comment-6b14800c33574ec027bab5d2) (D1 = B, D2 retained, D3 = A) and [consolidated Coordinator handoff](https://trello.com/c/cBHFpMrP#comment-6b14804dfbbb5aa920827fbd).  
**Related work:** [AIR-829](https://trello.com/c/cBHFpMrP) (this record); consumed contracts [AIR-826, AIR-827, AIR-828](https://trello.com/c/cBHFpMrP) (admission S5a/b/c) and S9/S10 of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md); held successors AIR-649 and AIR-651 (recommendation only, decision 12); evidence [AIR-829 inventory and feasibility](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md); parent contract [ADR 0237](0237-d1-native-target-architecture.md)  
**Supersedes:** None as a whole. It amends and supersedes in part the clauses listed in decision 13. Effective only on Acceptance; the runtime described is unchanged until its (not yet created) delivery cards land.  
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) fixes the cross-domain contract: one `film.id`, facts keyed by it **at write**, three-valued absence, no read-time attribution, indexed N-reads, and retirement as part of done. Personal ratings and Letterboxd facts are the largest remaining holder of the former document architecture (AIR-749 L1, L2, L3, L6, L7, L9). Verified at the pinned commit (details and anchors in the [evidence report](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md)):

- All mutable Personal JSON lives in `ratings_document` in 60 000-byte parts. A read assembles every part; a write deletes and re-inserts them all with a CAS. Every fenced write also bumps one shared `ratings_domain_authority.generation`, so all Personal writers serialize on one row.
- Facts are keyed `tmdb-<n>` or `lb-<lid>` and reached through the `links.json` alias map. `film.id` appears nowhere in the Personal store.
- `ratings_view` is a per-alias projection whose overlay scans in keyset pages of 300 under a 20 000-row ceiling; above it, or when the domain is held, the overlay throws and the Finds route and the prediction queue rebuild (which uses no personal field) fail with it.
- The only real atomic unit is a fact record plus its `ratings_view` rows. Diary pages, owner writes, the baseline import and the Watchlist effects are chains of separate commits that rely on idempotent replay and intents. Import terminal dispositions are atomic with guards ([ADR 0222](0222-letterboxd-import-coordination-documents-in-d1.md)).
- The production Film Page API emits `watched:false` for a missing, NULL or unknown value ([ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) decision 5 requires three values; only the inert aggregate seam implements them). Three different definitions of "consumed" coexist in the client alone.

What already works and must not be lost: the fact comparator and source ranks ([ADR 0023](0023-letterboxd-user-facts.md)), the Diary `ingestedAt` tie-break and recent-window rules ([ADR 0067](0067-diary-recent-window.md)), transition history (A→B→A), scan floors, the D1 authority marker and its fenced writers ([ADR 0084](0084-d1-authoritative-ratings.md), [0162](0162-d1-only-authority-retire-rollback-toolchain.md)), and the atomic terminal disposition with its history assertion ([ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [0222](0222-letterboxd-import-coordination-documents-in-d1.md), [0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md)).

## Owner concept direction (not acceptance)

Recorded on the card and not re-asked here: **D1 = B** phased cutover by *proven transactional boundaries*, one authority per fact at any moment, no lazy dual-read, per-stage parity, fence, drain, rollback or forward recovery and retirement; **D2** keep [ADR 0023](0023-letterboxd-user-facts.md) decision 7 (authoritative current fact-state plus atomic append-only history with provenance), Watchlist membership stays outside Personal ([ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md)), no history event for an unchanged reread, keep the ADR 0067 tie-break, scan floors and transition history, `effectiveOn` separate from `observedAt`; **D3 = A** honest three-valued API, no global unknown badge or filter, a complete read without a fact may be a first-watch candidate but never means `watched=false`, verified `watched=true` or a non-null rating means "consumed" for presentation only (no `watched=true` inferred from a rating), explicit `false` plus a rating keeps both facts, conflict, partial or unavailable is never presented as reliably NEW, [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) U1 and X4 unchanged. This direction is not a production GO.

## Decision

### 1. Domain boundary

Personal owns exactly: the **rating** fact, the **watched** fact, the **Diary viewing** entries, their **provenance and history**, the **scan floors**, the **historical source observations and lineage**, and the **control state** of the writers that produce them. It does **not** own Watchlist membership (ADR 0186), Started marks, owner reviews, Film identity (ADR 0241), Predictions (ADR 0245), availability or Events. A rating never establishes Film identity, and Personal never mints a Film.

### 2. Target model (illustrative names; no SQL number is reserved)

| Entity | Key | Content | Mutability |
| --- | --- | --- | --- |
| current fact | `(film_id, kind)`, kind `rating` or `watched` | typed value (rating: half-star or explicit none; watched: true or false), `observed_at`, `source`, `source_rank`, `ingested_at` (diary only), `observation_id`, `effective_on`, `rev` | updated only by the one fact writer when the comparator says the observation is newer |
| fact history | append-only | replaced value and observation, the new value, `change` (`first` or `changed`) | never updated; one entry per effective change only |
| viewing | `(film_id, viewing_key)` | watched date, rating at entry, rewatch flag, certainty | upserted by the Diary page writer by stable key; same-day rows without an id collapse to one entry |
| scan floor | `(film_id, scan_kind)` | last scan `observed_at` | monotonic |
| source observation | stable source identity | status `attributed`, `duplicate`, `pending`, `conflict` or `excluded` (with reason), manifest id | evidence; never read as a fact until attributed |
| lineage | `legacy_key → film_id` | legacy `tmdb-<n>` or `lb-<lid>` key, manifest id | historical reference only |
| reassignment ledger and displaced facts | per merge or split | holders, items, displaced rows | reversible merge and split |
| control rows | per concern | sync mode, run lease, rated-candidate state, diary-identity entries, removal lookups, import chunk state, operation history | as today, relational |

"Unknown" is the absence of a row. A rating row with a NULL value is the explicit "owner cleared / no rating"; there is no row for "never read". A watched row exists only as `true` or `false`; **no code path writes `false` except the owner watched mark** (unchanged). Verified: the target keeps the three states of ADR 0023 and ADR 0216, they are not new.

### 3. The one fact writer: precedence at write, atomic history, replay idempotence

One writer function per fact kind evaluates the ADR 0023 comparator **in SQL at write time**: `observedAt` → source rank (owner 4 > films list 3 > film page = watchlist 2 > export = diary 1) → diary `ingestedAt` only when both observations are diary (ADR 0067) → `observationId`. Within one batch it appends the history entry first against the pre-state (only for a first value or an effective change, so an exact replay and an unchanged newer reread append nothing and A→B→A appends a new `changed` entry), then applies `INSERT … ON CONFLICT DO UPDATE … WHERE <newer>`, bumps the row `rev`, and asserts the stage marker generation. `effectiveOn` is stored and does not participate in ordering. No Personal read function applies precedence, attributes, or repairs.

The per-write global `generation` bump is **not** carried over: the marker generation changes only at a stage flip (decision 6); per-row `rev` is the optimistic guard. This removes the single-row serialization of every writer.

### 4. Identity: `film.id` at write via ADR 0241, no second resolver

Every writer obtains `film.id` from the Film domain's admission contract (ADR 0241 and its S5a/b/c and S9/S10 outcomes) before writing. There is no resolver, mint, title inference or read-time attribution inside Personal. A Letterboxd or TMDB observation whose identity is not yet attributable is recorded as a `pending` or `conflict` **source observation**, is never read by film-keyed readers, and is attributed by the admission outcome when it exists; a temporary failure or unresolved conflict never creates another Film. `links.json` stops being an identity index; its verified claims are the Film domain's typed external-id state, and the legacy alias becomes a lineage row.

### 5. Read contract (three-valued, bounded)

Readers use indexed point, batch (`film_id IN (…)`, bounded by the caller's candidate set) or keyset reads over the primary key; there is no whole-collection read, no blanket JSON table, no overlay scan, and no global cap standing in for an index. The Film-level read returns `watched: true | false | unknown`, `rating: {state: known | none | unknown, value}`, and `consumed` = `watched === true` OR a known non-null rating, for presentation only. A rating never produces `watched = true`; an explicit `false` with a rating keeps both. A conflict, partial coverage or an unavailable read is reported as such (`conflict`, `partial`, `unavailable` with a typed reason), never as `false`, never as reliably NEW. Predictions do not depend on any Personal eligibility or freshness fact (ADR 0245 U1 and X4 unchanged).

### 6. D1 = B: stages are derived from the writer/effect/transaction matrix

The evidence report derives the cut points from where today's code ends a batch and relies on replay. Rule: **cut only where the code already commits separately; never where a CHECK-tripping guard, a marker assertion or `viewWrites` rides in the same batch.** The stage count and order below are the design's current derivation, are provisional, and may be merged if a dependency cannot be separated safely; they are not a prescription of three stages or of a marker per stage.

| Stage | Contents | Why it is one unit | Cuttable from the rest |
| --- | --- | --- | --- |
| **A. Facts core** | links → lineage, fact records, `ratings_view`, conflicts, owner rating and watched writers, Watchlist `scan_facts` application, baseline fact writes, **all reader and consumer predicates of decision 5 and 7** | `casOwned` commits the fact record and its view rows in one batch and every fact writer shares that primitive; readers must move with the writers (no dual-read) | no; this is the proven atomic unit |
| **B. Diary history and cursor, removal queue** | `diary/history.json`, `diary/state.json`, `removal-rating-lookups.json` | today these are separate commits ordered history → facts → cursor, with the cursor last; history failure aborts before facts | yes, cursor last; may follow A |
| **C. Control and import documents** | diary-identity, rated candidates, import chunk intent/receipt/candidates, manifest, run, executor, orchestration | the diary-identity `reservationGuard` and the ledger statements share batches with the Watchlist; terminal dispositions carry guards | diary-identity must stay SQL-visible and cannot be cut from the Watchlist ledger statements |

Each stage, before its marker flips, must define and prove: the old and new authority table; the **sole writer** in each state; read routing; any temporary adapter with a bounded lifetime and an exit condition (no lazy dual-read); a baseline manifest with digest and coverage; delta capture and deterministic catch-up; the old-writer drain; **exact parity under the fence**; an atomic marker flip (one fenced batch, following the [ADR 0222 template](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md#6-the-adr-0222-cutover-mechanism-as-a-template), whose case-specific parts are not copied); stale-writer exclusion by marker generation; a rollback floor before the flip and **roll-forward only** after it; the phase-gate evidence; and the retirement of everything it replaces. A stage does not complete without retirement.

### 7. Consumers: before and after (D3 = A)

| Surface (anchor in evidence §7) | Before | After |
| --- | --- | --- |
| Main viewing filter «Новые/Пересмотр» | rating only; `watched` ignored; unknown arrives as null ⇒ new | consumed = watched true or known rating; unknown, conflict or unavailable is not offered as NEW and shows no global badge or filter |
| NEW badge | unknown flags only on the inert aggregate path; unknown = missing = NEW | NEW only for a complete read with no fact; unknown, conflict, partial or unavailable is never NEW |
| Finds (client and server) | client rating-only, server watched or rating or watchlist either value | one consumed definition; watchlist exclusion computed from the Watchlist authority, not a Personal column |
| Similar films | watched or rating | same consumed definition |
| Film Page API | `watched:false` for missing (production) | `watched` is `true`, `false` or `unknown`; rating `known`, `none` or `unknown`; refusal stays a typed 503 |
| `/api/enrichment/view` | unknown rating and known-unrated both null | distinct states; no field inferred |
| Footer `newUnseen` | watched or rated excluded; unreadable ⇒ `{state:'unknown'}` | unchanged semantics over indexed reads |
| Prediction queue rebuild | reads the whole view although it uses no personal field | no Personal read; independent of Personal availability |
| Diagnostics freeze, `FilmAggregate`, Events removal rating | collapse unknown to unrated; aggregate is correct but inert | three-valued everywhere; removal rating stays confirmed half-star only |

Fixtures planned for each row (decision 14); no unrelated UX redesign.

### 8. Rewatch and Diary viewings

Viewings are keyed rows. A Diary page upserts the viewings it read and derives nothing from history: facts are written through the one fact writer, not from the viewing rows (this preserves today's behavior where the history argument of `ratingEvidence` is unused). A rewatch is a second viewing of one Film; Film Page history reads viewings by `(film_id)` through the date index. The Diary cursor is committed last and only after the facts of its page.

### 9. R2 and retirement

R2 holds only immutable raw evidence (the Letterboxd archive evidence) and justified idempotency artifacts. For each current object the decision is: **keep** the raw archive evidence and the frozen `verified-films.json`; **keep with a stated retention rule** the owner-action receipts under `admin/actions/letterboxd_*` (no retention exists today; the rule is a delivery obligation); **retire** the import registry, the R2 slot Event patches that duplicate a rating, `enrichment/films/*/actual.json` (reads) and the remaining R2 fallbacks once Stage C proves no reader. No new scheduler, queue, mirror or compatibility reader is introduced. Retired at the exit of the stage that replaces them: `ratings_document` Personal keys, `ratings_view`, migration 0055's index, `links.json` as an index, `conflicts.json` (write-only), `ratings/migration.json` (dead), the `applyFilmsListScan` writer (no production caller; floors migrate as data), `listDocuments` (test-only), schema v1 `actual_rating` and `ratings-seed.js`.

### 10. Terminal disposition and attempt accounting

[ADR 0207, 0222 and 0227](0222-letterboxd-import-coordination-documents-in-d1.md) are **retained in substance**: the terminal disposition of one rated candidate (the fact, the candidate state and the operation-history assertion) commits in one batch and a stale operation history rejects all of it; preceding irreversible effects (an external write, a Film admission) are distinct from terminal settlement and are replayed from intent. Chunk-level settlement stays assertion-based over idempotent per-film batches keyed by observation id, because a chunk cannot be one bounded batch (statement bound unmeasured; in-repo precedent ≤ 950). A transient upstream answer spends no attempt; only a `gone` or `definite` answer charges one (caps unchanged: diary-identity 6, rated candidate 6, canonical receipt 5, removal lookup 3).

### 11. Historical reconciliation (evidence-accounted)

Baseline conversion walks stable source identities (fact keys, links aliases, import observation ids), collapses aliases of one Film **without losing** a source, invents no identity, and consumes the outcomes of ADR 0241 S9/S10 for identity. The manifest accounts for every input: **input = attributed + duplicate + pending/conflict + explicitly excluded (with reason)**; an incomplete manifest fails closed (the facts are not flipped and a missing key is never an absence). Merge and split are reversible and fenced through the reassignment ledger. Unattributed rows stay `pending`.

### 12. Interfaces and held work

AIR-826/827/828 (admission S5a/b/c) are consumed for admission only; S6 inferred candidates, S9 and S10 are consumed, not reimplemented. Independent: AIR-654, AIR-769, AIR-768, AIR-774, Person (ADR 0236), AIR-623. **Recommendation only** for the held AIR-649 and AIR-651: AIR-651's history-on-demand reads the Diary viewings of Stage B and should be re-scoped to that table after Stage B rather than extend the document read; AIR-649's rating-coverage concern disappears once the coverage is a property of the fact rows. Neither disposition is decided here.

### 13. Retain, amend or supersede map

| ADR | Disposition | What |
| --- | --- | --- |
| [0023](0023-letterboxd-user-facts.md) | **Retain** decisions 1 to 7 (semantics, comparator, history, `effectiveOn`, three states); **amend** the storage clauses | the document-per-film record and alias-key storage are superseded by the relational model |
| [0024](0024-letterboxd-scan-summary.md), [0067](0067-diary-recent-window.md) | **Retain** | 0024: a complete scan is one summary observation (the scan floors) and a record is rewritten only on a value change; 0067: tie-break, recent window, same-day rules; only the history storage moves (Stage B) |
| [0084](0084-d1-authoritative-ratings.md), [0162](0162-d1-only-authority-retire-rollback-toolchain.md) | **Retain** the marker and fence principle and the no-R2-rollback rule; **supersede in part** the whole-document store and the per-write generation bump | marker generation changes at stage flips; per-row `rev` replaces the global bump |
| [0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) | **Retain** | membership stays outside Personal |
| [0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [0222](0222-letterboxd-import-coordination-documents-in-d1.md), [0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) | **Retain** atomic terminal disposition, history assertion and the cutover template; **amend** the documents-in-D1 storage | candidates and chunk state become rows (Stage C) |
| [0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) | **Retain** decision 5; its Personal section becomes the production read | the inert seam is activated by Stage A |
| [0221](0221-shared-letterboxd-check-state-in-one-document.md) | **Retain** reservation ownership; **amend** the single-document storage | rows with a direct reservation predicate |
| [0237](0237-d1-native-target-architecture.md), [0240](0240-events-are-d1-owned-relational-facts.md), [0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), [0243](0243-canonical-film-search-and-read-contract.md), [0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), [0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) | **Retain** unchanged | Personal consumes them and changes none |

Each affected record gets an `Amended by ADR 0246` cross-reference only on Acceptance, without rewriting history.

### 14. Delivery graph (atomic, real prerequisites; no cards or SQL numbers created here)

```mermaid
flowchart TD
  P0[Offline: schema, comparator, fixtures, replay harness] --> P1[Stage A prep: baseline manifest + parity tool, dormant]
  S9[Consumed: ADR 0241 S9/S10 outcomes] --> P1
  P1 --> A[Stage A: facts core + consumers, fenced flip]
  A --> A2[A exit: retire view, links index, conflicts, films-list writer]
  A --> B[Stage B: Diary history, cursor, removal queue]
  B --> B2[B exit: retire history and queue documents]
  A --> C[Stage C: control, candidates, import documents]
  C --> C2[C exit: retire documents, R2 readers, receipts rule]
  A2 --> Z[Retire ratings_document Personal keys]
  B2 --> Z
  C2 --> Z
```

Prerequisite chain is real: consumer predicates (decision 7) ship with Stage A (a Personal read cannot move without its consumers: no dual-read); Stage B and C need A only for the fact writer and the marker, not for each other. Offline delivery stays inert until its stage is activated by a separate owner-approved plan.

## Alternatives considered

- **Keep the document store, only add `film.id` keys** — rejected: retains the whole-document read and the single-row writer serialization, and leaves read-time attribution and the 20 000-row overlay ceiling.
- **One big-bang cutover** — rejected by the owner (D1 = A not chosen); the cut set is not atomic (decision 6).
- **Store every reread as a history event** — rejected by the owner (D2); it would turn an idempotent reread into write amplification with no new information.
- **Infer `watched = true` from a rating** — rejected (D3); a rating does not prove a viewing.
- **A global "unknown" badge or filter** — rejected (D3 = A).
- **Lazy dual-read during migration** — rejected (D1 = B): two authorities for one fact.

## Consequences

- Per-Film reads and writes become indexed and independent; the shared-row writer serialization, the overlay ceiling and the unrelated-outage coupling (Finds, queue rebuild) disappear.
- New complexity: three staged cutovers with their own parity, fence and retirement; a baseline reconciliation with a closed accounting identity; consumer predicate changes visible to the owner (decision 7).
- Risks: unmeasured production cardinalities and D1 batch limits; the `ratings_view.watchlist` consumers (Finds "either value excludes", footer) need an equivalent from the Watchlist authority; the default is proof by fixtures with a bounded read-only lineage fallback.
- Compatibility: ADR 0245 U1 and X4 unchanged; Film Page API gains explicit three-valued fields.

## Recovery and migration boundary

Before a stage's marker flips, the stage is reversible (create-only import, rollback floor). After the flip there is **no rollback, only roll-forward**. Nothing here is authorized: no flag, Task, data write, schema apply, import, backfill, cutover or implementation PR. Each stage activation is a separate owner-approved plan, and Acceptance of this ADR authorizes only inert implementation of its agreed scope.

## Evidence

- **Original decision:** not decided; concept direction [Trello 6b14800c33574ec027bab5d2](https://trello.com/c/cBHFpMrP#comment-6b14800c33574ec027bab5d2).
- **Implementation:** none.
- **Dated verification:** [AIR-829 inventory and offline feasibility, 2026-12-05](../evidence/architecture/air-829-personal-domain-inventory-and-feasibility-2026-12-05.md): code inspection plus a synthetic in-memory SQLite harness. **Tests run:** the harness only (13 scenarios PASS, per-Film reads indexed; Node 22). **Not run and planned:** the repository suites against this change (docs-only), consumer fixtures of decision 7, stage parity and drain tests, concurrent-writer tests, D1 batch-limit measurement, production cardinality read-only counts.
- **Uncertainty:** live marker values, sizes and counts; AIR-749 rows L4, L5, L8 undefined in the audit; files not read (`upstream-cooldown.js`, `watchlist-membership.js`, `watchlist-cutover.js`, `identity-work.js` beyond routing, the rated-admission domain module); whether any producer of the films-list scan exists outside the repository.

## Follow-ups

Implementation cards are created only after Acceptance and are not listed here. Held: AIR-649, AIR-651 (decision 12). Documentation to update on Acceptance: [persistence and migration](../architecture/persistence-and-migration.md#personal-facts-actual-storage-versus-the-proposed-target), [Letterboxd user facts reference](../reference/integrations/letterboxd-user-facts.md), the ADR registry.
