# ADR 0237: D1-native target architecture: one cross-domain contract for identity, ownership, derivation and retirement

**Status:** Accepted  
**Amended by ADR 0256:** [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13, option B; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1506#issuecomment-7676601959)) amends INV-2 so that one verified, eligible TMDB movie admits a Film and an unverified Letterboxd id needs no proof of absence; the amendment takes effect through its gated delivery (S7), the current-runtime descriptions below stand until then.  
**Amended by ADR 0255:** [ADR 0255](0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md) (Accepted 2026-12-12, option A; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1459#issuecomment-7649975551)): INV-2 wording: a trusted claim has two closed proof classes, authoritative upstream and accepted historical inference. The original decision and its unaffected scope remain historical and binding; the amendment takes effect through its gated delivery, not by this reference alone.  
**Original decision date:** 2026-12-05 (Product Owner, option A: Accepted, design HEAD `e4daf7d`)  
**Recorded at:** 2026-12-04, from `main` `e91c8b8` (the audit baseline); revised 2026-12-05 with the accepted audit, `main` at `02515ef`  
**Approval source:** [Product Owner final disposition, option A, Accepted, 5 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1234#issuecomment-7434518536), recorded by the Delivery Controller after the [independent re-review PASS](https://github.com/vladimino/iptv-watchlist/pull/1234#pullrequestreview-6201499019)  
**Related work:** [AIR-771](https://trello.com/c/JfHNRgxJ); approved audit input: [AIR-749 revision 5](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md) (accepted by the Product Owner, option A, 5 December 2026, [decision](https://github.com/vladimino/iptv-watchlist/pull/1235#issuecomment-7434088654), merged at `02515ef`); informationally related, not prerequisites: [AIR-749](https://trello.com/c/CUd1OuQ0) (actual-state audit), [AIR-768](https://trello.com/c/rYrPyzwa) and [AIR-769](https://trello.com/c/z96Skw6c) (frozen domain successors), [AIR-770](https://trello.com/c/Ev1PUval) (held migration chain), [AIR-748](https://trello.com/c/awpxoPlJ), [AIR-747](https://trello.com/c/KJoj97xA)  
**Supersedes:** None. It amends no Accepted record; clause dispositions below are proposals that take effect only through the explicit amendments of decision 9.  
**Superseded by:** None
**Clarified by ADR 0245:** Clarified in part by [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (Accepted 2026-12-05; accepted design only, the runtime described here is unchanged until its cards deliver it): decision 6 clarified: retry exhaustion is lifted by the existing owner recovery, never reset automatically on a rebuild, an EPG generation or a refresh.  

## Context

The migration to D1 moved storage authority domain by domain ([persistence and migration](../architecture/persistence-and-migration.md#authority-per-domain)). It was designed to end in a relational system: D1 as the single source of current structured facts, R2 for immutable payloads. The strategic direction is already written in [AGENTS.md](../../AGENTS.md#strategic-architecture-direction-target-not-runtime-status) as three principles (relational first, compute first, retirement is part of migration) and a canonical Film and Person model. What is missing is **one normative contract at the level of the whole system** that the domain ADRs can be checked against. Today the intent is spread over ADR 0154, 0162, 0186, 0203, 0207, 0213–0219, 0224, 0228–0232, 0234 and 0236, each correct for its own scope, and several of them preserve a document-era shape:

- The Film read aggregate of [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) resolves personal and prediction facts through a Ratings link index and per-request candidate coverage (decision 5 and 6b), because those domains were keyed by Letterboxd id, `tmdb_<n>` and legacy storage keys, not by `film.id`.
- Prediction model input is built from the published EPG programme copy or the Discovery admission payload, not from a canonical Film read: the AIR-749 audit (section 3, code-reachable and authority-gated at the pinned baseline) traced `programme.json` through the published EPG document chunks to the selection and manifest paths, with no `film_metadata` or credit row read. A canonical change to a programme member's Film therefore does not reach the model input until the next EPG publication. ADR 0216 decision 6b (selected G1) and ADR 0229 decision 6 (selected D6-A) are asymmetrical but compatible current contracts, not mutually invalid: G1 is a read contract (the aggregate marks the `predictions` section `partial` while Ratings coverage is incomplete) and D6-A is a write qualification that already allows a first prediction without personal-rating history. The intent of D6-A survives into the target; its ratings-index precondition does not. The direct target is prediction ownership by `film.id`; historical conflict evidence stays protected.
- Enrichment scopes ([ADR 0219](0219-discovery-film-enrichment-and-refresh.md)) are memberships with their own enable flags and cutoffs. They are a safe rollout device, but nothing yet says when a cohort ends or that it must never become a permanent eligibility boundary.
- Compatibility mirrors, frozen R2 objects and fallback branches are documented as retained or retired one at a time, with no common rule for the exit.

**What this record is not.** It is not a statement of production conformance; every "actual" cell below is the documented contract, to be reconciled with the AIR-749 findings and the live markers (read live, never from this page). It is not a physical schema, a migration, a flag, a backfill, a Scheduled Task or a production operation. It does not resume AIR-768 or AIR-769, change the scope of any running producer, or reopen [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) (no proven conflict was found).

**Concept Review outcome.** The handoff asked for a Concept Brief only for a genuinely open material fork. The four candidates named on the card were checked against the record. Three are decided by Accepted records; the fourth (where Event payloads live) is only partly settled and is left to the independent Events stream, which the owner's audit input (comment on PR 1234) directs. The accepted audit also raises the Ratings and Letterboxd documents (last row); that is not a target-level fork, because the strategic direction already excludes a former document architecture relocated into D1, so it is stated as the target and not put to the owner as a choice among equivalent options.

| Candidate fork | Already decided by | Target-level consequence here |
| --- | --- | --- |
| Absence of an external id: proven absent versus failed lookup | [ADR 0217](0217-source-independent-film-admission.md) decision 3 (only `tmdb_none` admits; a `404` is distinct from other answers) and [ADR 0215](0215-identity-evidence-full-model.md) decision 8 (absence is per deterministic key, never "not checked") | INV-2 generalizes the rule to both external ids; no new product choice |
| Personal absence semantics | ADR 0216 decision 5 (`watched:false` only from a stored row with complete coverage; a missing Diary entry is never "unwatched") | INV-5 states the three-valued rule for every domain; no new product choice |
| Conflict resolution | [ADR 0213](0213-film-identity-evidence-ledger.md), ADR 0215 decision 6, ADR 0228 and ADR 0236 (evidence retained, never guessed, owner-gated correction, lossless merge and split) | INV-12 restates them; automatic guessing stays excluded |
| Mutable event state versus immutable payload, and where Event payloads live | Only the product requirements are settled (current canonical title at read, historical content preserved, chronology, uniqueness, references, recovery). The storage split of [ADR 0230](0230-events-publication-index-in-d1.md) (D1 index, R2 payload) is the current Accepted contract but is **not** a settled target: the AIR-749 audit (section 13) found its R2 rationale is the recorded owner direction, not size, cost or recovery evidence | INV-11 states the product invariants and a D1-by-default target; the split is reopened for the independent Events stream, not decided here |
| Personal facts and Letterboxd documents stored as whole JSON documents in D1 (`ratings_document` parts, a link index beside the canonical external ids, a `ratings_view` overlay scan, a rated-candidates document; audit L1 to L9) | Decided by the strategic direction in [AGENTS.md](../../AGENTS.md) and by this ADR's own rejection of document-first (Alternatives). [ADR 0084](0084-d1-authoritative-ratings.md) decisions 1, 4 and 5 (whole mutable documents, an alias-keyed view) and [ADR 0222](0222-letterboxd-import-coordination-documents-in-d1.md) decisions 1, 2, 4 and 8 (candidate and import coordination documents retained in D1) are current contracts, proposed for amendment of their storage and authority mechanisms only | The target is a relational domain model. A bounded keyed-document stage is allowed only as an explicitly bounded transition if a concrete need is proven; keeping the documents as the target is rejected. Detailed model, reconciliation, exceptions and migration order belong to the personal-facts domain ADR at roadmap reconciliation; a genuinely new domain trade-off is surfaced then |

Domain-level variants (for example the exact prediction ownership transition, or the universal enrichment queue) remain with the frozen domain ADRs, which will raise their own Concept Briefs. If review finds a fork that was missed, work on the affected part stops and a brief is posted on AIR-771 before further detail.

## Decision

This record adopts one system-level contract made of fifteen invariants (decision 1), an authority matrix (decision 2), and rules for admission, ownership, derivation, coverage, naming, retirement and staging (decisions 3 to 10). Decisions 11 to 12 give the acceptance matrix and the unknowns. Nothing here is delivered, deployed or activated.

### 1. Invariants

| ID | Invariant |
| --- | --- |
| INV-1 | One admitted Film has one permanent `film.id`. Every confirmed identifier (Letterboxd id, TMDB id, redirects from merges) resolves to it through an indexed read: conceptually `getById`, `getByLID`, `getByTmdbId`. |
| INV-2 | **Amended by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13), target contract:** an external id has a typed state per scheme: `verified`, `proven_absent`, `unresolved` or `conflict`; for a scheme not looked up the reader sees `missing` (unknown), which is not persisted and is never absence. Admission needs at least one positively verified, eligible Film identity; one verified TMDB movie suffices and no proof of absence or debt is required for an unknown Letterboxd id. A trusted claim has the closed proof classes of ADR 0255 decision 9. `unresolved` and `conflict` never create another Film; a pending admission is work state and never a Film. Original wording, superseded in that scope and kept as history: An external id has a typed state per scheme: `verified`, `proven_absent`, `unresolved` (a temporary failure or an unproven lookup) or `conflict`. Admission needs at least one positively verified Film identity and, for each scheme that is not verified, positive proof of absence under ADR 0217 decision 3 (a validated no-TMDB relation, distinct from a `404`, a disagreement or a TV title); two absent ids never admit a Film, and `inferred` or untrusted evidence is never verification. `unresolved` and `conflict` never create another Film. A pending admission is work state and never a Film. |
| INV-3 | An ordinary read (`getBy*`, detail, list, search, aggregate) makes no external call, writes nothing and performs no cross-domain attribution. Repair belongs to named writers ([ADR 0107](0107-get-head-read-side-effect-boundary.md)). |
| INV-4 | Every domain fact is related to `film.id` **when it is written**. An external key (Letterboxd id, `tmdb_<n>`, a historical storage key, an EPG title) is source reference or lineage and is never the ordinary runtime owner or join key. |
| INV-5 | Absence is distinguished from unknown in every domain. A reader reports `absent` only from a domain-authoritative proof: a stored row, an explicit recorded null, or a complete indexed empty result in the owning domain (for example no current prediction after ownership reconciliation). Not every absence needs a materialized null row. Typed `conflict`, `partial` and `unavailable` are preserved, and anything else is `unknown`. `watched:false` is explicit evidence and is never inferred from a missing Diary entry. An absence proof never depends on the coverage of an unrelated domain. |
| INV-6 | A Film has at most one logical **current prediction**, with lineage. Reading or writing it needs neither a personal rating nor an EPG show. |
| INV-7 | Film metadata, localization, credits and posters change independently of EPG publication. EPG supplies availability and priority and is never the authority for Film metadata or for prediction eligibility. |
| INV-8 | Eligibility, readiness, freshness, priority and candidate selection are derived from authoritative facts where efficient. Persisted state is limited to control state (decision 5) or a justified bounded projection. |
| INV-9 | Every admitted Film is in every applicable lifecycle process: metadata and credits enrichment, poster enrichment, availability matching, prediction and refresh, attribution of personal facts and history. Origin, membership and availability set priority and never permanent eligibility. A cohort is a staged rollout with an exit condition, never a permanent exclusion. |
| INV-10 | There is one canonical Russian-first display-title policy and one search contract (decision 7), shared by every consumer. |
| INV-11 | Structured Events and their relationships (identity, occurrence and publication chronology, uniqueness, Film and other references, delivery and owed state) are owned by D1 by default. Only a concretely justified payload exception (a demonstrated size, streaming or recovery need) may live in R2. Historical Event content is preserved, and a legitimate per-type lifecycle mutation is allowed as a rule of that type, separate from historical content. Stable logical references and late-publication chronology are product invariants; a pre-created R2 key is one way to meet them, not a requirement. An independent domain commit can owe asynchronous publication inside the system, so delivery or acknowledgement state needs a necessity proof rather than a blanket prohibition; existing D1 carriers are reused only where justified, and the independent failure semantics of ADR 0233 stay until explicitly changed. An Event shows the current canonical title at read time; the original text stays in the stored content. |
| INV-12 | A real identity conflict is resolved explicitly, with its evidence preserved. A guessed value never replaces an unknown or conflicting fact. Merge, redirect and split are lossless and reversible; a corrected ownership is recorded, not overwritten. |
| INV-13 | Retirement is part of done. A migration names the readers, writers, keys, queues, mirrors, fallbacks and controls it replaces, plans their retirement with an exit condition, and proves ordinary runtime no longer depends on them. Temporary compatibility carries its own exit condition. |
| INV-14 | Selecting or showing N Films reads those N Films, not the whole collection, unless a proven reason is recorded. Reads are indexed and bounded; a display cap is not a storage cap. |
| INV-15 | Existing safety semantics are preserved and not hard-wired to their current mechanism: policy exclusions, per-Film isolation of the producer pass ([ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md), AIR-711), claim revocation and veto ([ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) (claim-planner ledger amendment), AIR-624), and the Watchlist freshness contract (AIR-697, at most ten minutes from normal Sync completion for the Film to reach identity, core metadata and availability or a correct absence). |

### 2. Authority matrix

"Actual" is the documented contract per the [authority table](../architecture/persistence-and-migration.md#authority-per-domain) and the Accepted ADRs; markers, generations and flags are read live. "Target" is what this ADR requires. "Transitional" names compatibility that needs a retirement outcome under decision 8. Physical table names are deliberately not fixed here.

| Domain | Facts | Owner and single writer | Canonical keys and relationships | Read contract | Storage and payload boundary | Actual / Target / Transitional |
| --- | --- | --- | --- | --- | --- | --- |
| Canonical Film identity | Film, identity claims, aliases, redirects, typed external-id state, identity evidence | Film/Person domain; fenced canonical adapters and the admission coordinator (ADR 0207, 0217) | `film.id`; claims for Letterboxd id and TMDB id; `film_redirect` | Indexed `getById`, `getByLID`, `getByTmdbId`; same entity, no external call | D1 only. R2 holds immutable evidence sources and recovery artifacts, never a value | **Actual:** D1 `open` for Film/Person; lid-only admission and evidence ledger delivered dormant. **Target:** typed external-id state (INV-2) and one admission convergence. **Transitional:** historical keys as lineage |
| Film metadata, localization, title | Per-field metadata with provenance, localization sources, effective title, owner reviews | Same single canonical writer (ADR 0214, 0224) | `film.id` | Display section by indexed read; no EPG dependency | D1. R2 `metadata.json` and `admin/owner-reviews.json` are compatibility mirrors | **Actual:** D1 authority with mirrors. **Target:** no mirror read in the ordinary path. **Transitional:** mirrors until their exit condition |
| Credits and Person | Credits, canonical Person, records, names, portraits | Person domain per ADR 0236 | `person.id`, `film.id`, role on the credit | Complete reverse filmography by keyset page | D1. Portrait bytes are R2 binary objects | **Actual:** role/source Person records. **Target:** ADR 0236 unchanged. **Transitional:** per ADR 0236 decision 11 |
| Watchlist membership | Membership, order, version, last scan | Letterboxd Sync (ADR 0186, 0203) | Verified Letterboxd claim to `film.id` | Indexed membership read by `film.id` | D1 pointer and snapshot rows. `watchlist.json` is a mirror | **Actual:** D1 authority, mirror retained. **Target:** membership relates to `film.id` at write; no consumer reads the mirror. **Transitional:** mirror |
| Availability | Shows of the published generation, derived window | EPG publication (ADR 0079, 0142) | Show row to `film.id` at write; EPG title is a source reference | Indexed availability read by `film.id` | D1 generation. R2 programme objects are mirrors | **Actual:** published generation in D1 with mirrors; EPG documents also carry film display fields for some consumers (to be confirmed by AIR-749). **Target:** availability and priority only (INV-7). **Transitional:** document fields and mirrors |
| Personal facts | Authoritative watched, rating and Diary facts with provenance; raw archive evidence; admission, candidate and import coordination; derived views; retry, cooldown and idempotency control | Ratings domain (ADR 0084) and the admission coordinator (ADR 0222) | Fact to `film.id` at write; external lids kept as lineage | Indexed read by `film.id`; `watched:false` only from a proven row | Relational facts in D1 by invariant. Raw archives and idempotency ledgers in R2 where justified | **Actual:** keyed by Letterboxd and TMDB ids through the Ratings link index (ADR 0216), stored as whole `ratings_document` JSON documents in D1 (audit L1 to L9). **Target:** each class above modeled by its own invariants, not by the current document boundaries, and attributed to `film.id` at write. **Transitional:** the documents and the link index, with an exit condition per decision 8 |
| Predictions | Current prediction, lineage, fingerprint, profile versions, queue control | Prediction domain (ADR 0078, 0194, 0229) | One current pointer per `film.id`; historical holders are lineage | Targeted read by `film.id`; no Ratings or EPG dependency (INV-6) | Control and snapshot state in D1; version-body placement is decided by the prediction ownership ADR (decision 8) | **Actual:** ADR 0078 decisions 1, 4 and 5 bind storage-key identities, a whole-document queue replace and R2 immutable bodies; model input comes from the programme copy or admission payload, not canonical Film (audit section 3). **Target:** direct ownership by `film.id`, canonical Film candidate metadata, eligibility and selection derived from indexed owning facts, and only justified control state retained. **Transitional:** ADR 0078 decisions 1, 4 and 5 and the historical holders (reconciliation only, historical conflict evidence protected), replaced by clauses proposed in AIR-768 and AIR-748 |
| Discovery observations | Observations, decisions, candidate scores | Discovery (ADR 0085) | Its own keys until admission | Domain reads | D1 ledger; archive segments in R2 | **Actual and Target:** an observation is not a Film. Its storage and lookup shape is not thereby proved target-conformant and is reviewed with the domain. **Transitional:** none |
| Admission work state | Pending admission, retries, reservations | Admission coordinator | Source key, never `film.id` | Control reads | D1 control state | **Target:** explicitly work state (INV-2) |
| Producer control state | Leases, retries, cooldowns, in-flight operations, receipts, idempotency | Each producer, fenced | Operation keys | Control reads | D1 | Retained (decision 5). Live shared control rows are distinguished from retired projector residue in decision 8 |
| Events | Identity, chronology, uniqueness, references, delivery or owed state, content | Events domain; today the publication index of ADR 0230 and the per-type writers | Event key; Film reference by `film.id` | Index read; title resolved at read | D1 by default; R2 only for a justified payload exception | **Actual:** Accepted ADR 0230 contract: D1 publication index, R2 payload under stable keys, some legacy types replaced by compare-and-swap, `events/items/` archive. **Target:** INV-11, D1 by default; detailed design and any amendment of ADR 0230 belong to the independent Events stream. **Transitional:** the current split and the historical archive until proven replaced |
| Owner preferences | Filter presets, Started marks, owner reviews | Own domains | Own keys; Film reference by `film.id` | Domain reads | D1 | Retained |
| R2 | Immutable payloads, archives, backups, raw inputs, binary objects | Named writers only | Content or run keys | Via a D1 pointer | Object storage | Retained where justified; never a competing operational authority |

```mermaid
flowchart TD
    ext["External sources: Letterboxd, TMDB, EPG feed"]
    adm["Admission coordinator: verifies identifiers, typed external-id state"]
    pend[("Admission work state: pending, retries")]
    film[("Canonical Film: one film.id, claims, aliases, redirects")]
    meta[("Metadata, localization, title, credits")]
    person[("Canonical Person, credits")]
    watch[("Watchlist membership")]
    avail[("Availability: shows of published generation")]
    pers[("Personal facts: ratings, watched, Diary")]
    pred[("Predictions: one current prediction per Film")]
    ctl[("Control state: leases, retries, cooldowns, receipts")]
    events[("Events: D1 by default, justified payload exceptions")]
    r2[("R2: immutable payloads, archives, backups, binary objects")]
    ext --> adm
    adm -.-> pend
    adm --> film
    film --- meta
    film --- person
    watch -->|"related by film.id at write"| film
    avail -->|"related by film.id at write"| film
    pers -->|"related by film.id at write"| film
    pred -->|"related by film.id at write"| film
    ctl -.-> film
    events -->|"film.id reference"| film
    meta -.->|"pointer"| r2
    pred -.->|"body placement per prediction ADR"| r2
```

### 3. Identity-first admission

- Admission resolves identity before anything else is related to the Film. It obtains and verifies the identities the source can verify (one verified, eligible TMDB movie suffices; a Letterboxd id is added when a Letterboxd-first proof supplies it, per ADR 0256), and records each scheme's typed state (INV-2).
- A `proven_absent` state needs positive proof by the rules already Accepted (ADR 0217 decision 3 for TMDB; page-check proof for a lid). A timeout, a rate limit, an unreadable or truncated answer or a missing coverage is `unresolved`: it defers admission or leaves the Film as it is and never mints a second `film.id`.
- A `conflict` (two Films claim one id, a verified id reassigned) is recorded with its evidence under ADR 0213, 0215 and 0228 and resolved by the existing explicit, owner-gated paths. No automatic merge or guess.
- Pending admission lives in work state keyed by the source reference. It carries no `film.id`, appears in no catalog, search or lifecycle process, and ends either in admission to an existing or new Film or in a recorded refusal.
- A Film row is created only by admission. The audit found one documented exception: the Producer `film_facts` unit does not set `requireExisting` and can create a Film row, while every other producer requires an existing Film. The target is that every producer requires an existing Film and an unknown source key goes to admission; the exception retires under decision 8.
- Lid-only admission keeps its Accepted shape (ADR 0217). This ADR neither activates nor cancels any lid-only branch; the earlier cancelled lid-only branches stay cancelled until a separate decision.
- Historical reconciliation (duplicate Films, wrongly attributed facts) is a bounded, evidence-driven, lossless operation per INV-12: redirect and preserve, never delete evidence.

### 4. Domain ownership and attribution

- Predictions, personal facts, Watchlist membership, availability, credits and history are written against `film.id` (INV-4). A fact that arrives keyed only by an external id is resolved to `film.id` by the admission path before it is stored, or it stays in its source domain as an observation. It does not become an independent identity.
- One logical current prediction per Film (INV-6). Whether a prediction exists is a fact of the prediction domain; the absence of a rating, an EPG show or a Watchlist membership is not a reason for the absence of a prediction. Eligibility and selection are derived from indexed owning facts, and only justified control and snapshot state is retained (decision 5). Historical storage holders are used to reconcile into the single current prediction and are never a normal planner input. The transition (reconciliation, cutover, retirement, conflict handling among several holders) belongs to the prediction ownership ADR (AIR-768), which must satisfy this record.
- Film metadata changes through the one canonical writer, independent of EPG (INV-7). An EPG update changes availability and priority; it changes no model input by itself. A metadata correction needs no EPG republication.
- Personal facts are modeled by their actual invariants, not by the current document boundaries: authoritative watched, rating and Diary facts and their provenance; raw archive evidence; admission, candidate and import coordination; derived views; retry, cooldown and idempotency control. The model preserves explicit null versus unknown, observation precedence, independent fact semantics, and atomic terminal dispositions with operation-history fences (ADR 0084 decision 4, ADR 0222 decision 4). The detailed domain model, reconciliation, exceptions and migration order belong to the personal-facts domain ADR at roadmap reconciliation.
- Canonical Person keeps ADR 0236 whole: role-neutral identity, normalized credits, source records and evidence retained, reversible and fenced merge and split, complete reverse filmography.

### 5. Compute first: derived versus persisted

Derived from authoritative facts, with no persisted copy required: lifecycle eligibility (which processes apply), readiness (ADR 0218 decision 4), freshness against source versions, priority (membership, availability, user interest), and candidate selection for a producer or for prediction. Selection reads indexed facts for the chosen Films (INV-14).

Persisted only as one of:

| Class | Examples | Justification required |
| --- | --- | --- |
| Control state | leases, retries, cooldowns, in-flight operations, receipts, idempotency keys, admission work state | Cannot be recomputed without losing safety or double-doing work |
| Owner decisions and evidence | owner reviews, locks, identity evidence, merge ledger | History and provenance; not derivable |
| Bounded projection with an owner | effective localization (ADR 0218), the Watchlist membership projection (ADR 0203), ratings view | A stated read cost the index cannot meet, one writer, a stated consistency rule and a retirement or review point |

Applied to Predictions (audit section 6.2): pending, hot and cold sets, counts, priority, work classes and the signatures used as cache keys are derived; persisted are per-Film retry records and the retry-exhaustion hold, the runner and writer leases, the run epoch, task and key/argument hashes, the recovery-intent revision, the conditional-write conflict fence, the carried priority with its own expiry, and an actual in-flight manifest if one is needed. The burden of proof is on the additional persisted state: a proposal names why indexed computation is insufficient, who owns it, how consistency and lifecycle are kept, and when it is retired. The AIR-697 freshness contract, per-Film isolation and the veto semantics are requirements on whatever mechanism is chosen, not endorsements of the current one.

### 6. Universal lifecycle coverage

Every admitted Film is covered by metadata and credits enrichment, poster enrichment, availability matching, prediction and refresh, and attribution of existing personal facts and history (INV-9). Origin of admission, Watchlist membership and availability raise priority. A Film that leaves the Watchlist or the EPG stays in the lifecycle. A cohort (rated, Watchlist, Discovery, history) is a rollout stage: each carries an exit condition (all members covered and proven) and, once met, the scope flag and cutoff are retired. Missing upstream facts are not fabricated. This ADR changes no running producer scope; AIR-769 details the enrichment queue. At the audit baseline none of the audited selection paths (Predictions queue, Catalog Enrichment membership, Producer Workflow snapshot) enumerates the canonical Film table: for example a Film admitted only through the rated archive or Diary and absent from the Watchlist, the programme and the Discovery catalog is never queued for a prediction, and Watchlist-only Films get no Catalog Enrichment member row for want of an emitter. Only a legitimate, explicit exclusion may remain: the documentary and concert fences of ADR 0154 are policy exclusions; retry exhaustion is a temporary state that must clear on refresh; the current exclusion of lid-only Films without a trusted TMDB claim and the rated-only omission are gaps against INV-9, to be resolved by the domain ADRs, not conformity.

### 7. Title and search

- One canonical Russian-first display title (ADR 0224) with fallback, original and alternative titles for search and protected owner overrides, used by Film pages, lists, Events and Admin. A consumer reads the current canonical title and never keeps a private name authority.
- One search contract for the main page and Admin over every known Film: canonical, original and alternative titles and supported ids, one result per `film.id`, and a permanent detail page independent of Watchlist, Finds, EPG, ratings or predictions. Membership and availability are filters, not the catalog boundary. Policy exclusions and real evidence and safety semantics remain. At the audit baseline no search over canonical Films exists: the home grid (watchlist members only, by title, original and aliases, never ids), Finds (non-member films airing with a fresh strong prediction, at most five) and Admin (programme films only) are three disjoint collections, and a canonical Film that is not a member or has no show is reachable only by a known `/film/tmdb_<n>` address. Ratings Events fill missing titles through a bridge that does not use the canonical display-title resolver.

### 8. Retirement: disposition of replaced paths

Each entry is retained, simplified, migrated or retired. "Exit" is the condition for the last two. Dispositions are the Accepted target of this ADR; the actual presence and reachability of each path is for AIR-749 to state.

| Path | Disposition | Exit condition and proof |
| --- | --- | --- |
| Ratings coverage as a runtime condition for reading or producing a prediction (ADR 0216 decision 6b) | Retire | Predictions read by `film.id`; scenario "prediction without personal rating" passes; no reader consults coverage |
| Ratings link index as the way to find a Film's personal facts | Migrate | Personal facts attributed to `film.id` at write; parity proven; index kept only as lineage |
| EPG document (`programme.json`, `published_epg_document`) as a source of Film metadata for any consumer | Retire | Consumers read canonical Film metadata by `film.id`; scenario "metadata update without EPG republish" passes |
| JSON queue or stage replicas that duplicate D1 control state | Retire | Already governed per family by ADR 0162 and ADR 0194; no runtime reader or writer remains |
| Historical prediction holders as a normal planner or reader input | Simplify | Reconciled into one current prediction per Film; kept as lineage only |
| R2 compatibility mirrors (`watchlist.json`, `metadata.json`, programme objects, owner-review mirror) | Retire | Zero ordinary readers proven; the retirement follows each domain's own gate and owner decision, not this ADR |
| Frozen `titles.json` and `people.json`, the static name dictionary | Retire | ADR 0236 decision 10; no runtime or build input |
| Local `*_DB_OPTIONAL=standin` and `r2` marker branches in production code | Retire | Tests move to independent fixtures; ADR 0162 decision 2 toolchain retirement complete |
| Enrichment scope flags and cutoffs | Retire when each cohort is covered | Decision 6 exit condition |
| Compare-only, one-off and historical operator tooling | Retire | Documented non-executable first, then removed |
| The authoritative chunked `prediction_queue` document (whole-document rewrite) and the stored lanes used as candidate selection | Migrate | Control state moves to relational rows; candidate selection is computed at batch start from indexed reads (audit section 6.2); ADR 0078 decision 5 is replaced in the prediction ADR. Exit: the runner, settle writes, recovery and the MCP queue tools no longer read the stored lanes |
| Prediction version bodies in R2 (fingerprint, version, profile version, assessment) | Retain pending justification | Not retained merely because immutable, and not moved without evidence. The prediction ADR states the size and hash justification or moves them. Reproducibility, hash and lineage verification and replay are protected either way |
| Prediction mutable R2 mirrors (`predictions.json`, `fingerprint.json`, queue, run, leases) | Retire | The D1 commit is the authority and no production reader is proven (audit section 6.3). Exit: no consumer, then the writes stop |
| Mutable R2 control, receipt and diagnostic families (monitor state, poster state, Discovery fault spool and archive pointer, `uncertain.json`, run and resolver diagnostics, Letterboxd admin-action receipts) | Migrate or retire, each by its own design or owner decision | Control state moves to D1 rows or the family is retired; justified immutable archives are retained. Mapping: [audit section 6.3](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md), not a second inventory |
| Whole-set owner-review replace | Simplify | Bounded keyed read and write, under the ADR 0236 Person stream where it already covers the Person side; mirror retirement stays with its domain |
| `published_epg_document` whole-document chunk rows read and parsed by consumers | Simplify | Availability read by `film.id`; the document remains a justified archive only if the EPG domain states why; no consumer decodes a whole document to find a few Films |
| Shared projector residue | Split | Retain live shared control rows (`projection_run` rows `catalog_enrichment` and `catalog_enrichment_run`; the `projector_window` reader fences until writers and readers are removed). Retire residue (`projection_state`, `projection_fence`, the `enrichment` row). Never drop a table that still has a live user (audit section 6.1). Current justified archives are distinguished from runtime copies |
| Ratings and Letterboxd whole-document authority (`ratings_document`, the link index, the `ratings_view` overlay scan, the rated-candidates document) | Migrate | To the relational personal-facts model (decision 4). Proposed amendments to ADR 0084 decisions 1, 4 and 5 and ADR 0222 decisions 1, 2, 4 and 8 are limited to storage and authority mechanisms. A bounded keyed-document stage is a transition only if a concrete need is proven, with its own exit. Raw archive evidence and idempotency obligations and ledgers are retained as obligations; this is not blanket retention of their current R2 placement, which follows the R2 rows of this table |
| Events: new writes under the legacy `events/items/` key family, per-type publication copies and per-carrier R2 ledger copies | Open (challenge) | The Events stream decides under INV-11; historical content is retained as evidence until a D1-owned or indexed copy is proven, and an owner decision covers migrating or freezing it. This ADR sets no disposition |
| Producer `film_facts` unit creating a Film row outside admission (no `requireExisting`) | Retire | Every producer requires an existing Film; an unknown source key is routed to admission; test that no producer path mints a `film.id` |
| Legacy holders of any fact in the target path | Retire | Named in the domain ADR's retirement list with proof |

Roadmap reconciliation accounts for every confirmed gap of the accepted audit (its section 8 is the gap list), not only the paths named here.

Retirement keeps necessary history, provenance, conflict evidence and safety guarantees (INV-12, INV-15). Code rollback never reverts D1 or R2 data, markers, Access or schedules, and retirement of data (as opposed to code) is a separately approved operation.

### 9. Cross-ADR clauses

Dispositions below are the Accepted target of this ADR. No other Accepted record is changed by this ADR; any amend or supersede takes effect only through a later explicit owner-approved amendment or superseding ADR, at which point the registry rows are updated.

| ADR and clause | Disposition | Note |
| --- | --- | --- |
| 0154 decisions 1, 3, 4 (EPG independence, last-known priority, a new generation changes priority only) | Retain | INV-6 and INV-7 |
| 0154 decision 1, the watchlist-membership condition of the cold lane, and decision 5 (stored programme or watchlist as the membership source while a snapshot is unsealed) | **Amend (proposed)** | Membership may order work but must not be an eligibility condition under INV-9; the amendment is part of the prediction ownership ADR |
| 0162 decisions 1 to 5 (marker rule, toolchain retirement) | Retain | INV-13 completes decision 2 for the remaining stand-ins |
| 0186, 0203 (Watchlist authority and projection) | Retain | Membership relates to `film.id` at write; mirror retirement per decision 8 |
| 0207, 0217 (admission coordinator, lid-only admission) | Retain | Typed state (INV-2) generalizes decision 3; no proof rule changes |
| 0213, 0215 (identity evidence) | Retain | INV-12 restates them |
| 0214 (per-field provenance) | Retain | Decision 10 already extended by ADR 0219 |
| 0216 decision 1 (lifecycle), 2 to 4 (input grammar, identity read-set, fence) | Retain | Read contract stays |
| 0216 decision 5 rows `personal` and `predictions`, decision 6b (selected G1, ratings-link coverage) | **Amend (proposed)** | G1 (read) and D6-A (write) are asymmetrical but compatible current contracts, not invalid. Target reads by `film.id`; the coverage obligation retires with the Ratings link index per decision 8. The amendment belongs to the prediction and personal-facts domain ADRs; until it is Accepted, ADR 0216 is binding as written |
| 0216 "computed per request, not a new table" | Retain | A shared aggregate is optional; direct indexed reads are the contract |
| 0218 decisions 1 to 4 (derived readiness, narrow dimension state) | Retain | Matches INV-8 |
| 0219 decisions 1, 2, 5 to 8 (one producer, inbox, priority, execution, repair, credits) | Retain for Film scope | Already amended for Person by Accepted ADR 0236 decisions 1, 2, 3, 5, 9, 10 and 11; that Person typed state, fairness and independent Person lifecycle are preserved unchanged |
| 0219 decisions 3 and 11, the Film-scope parts that remain applicable (scopes as enabled memberships with cutoffs) | **Amend (proposed)** | Film scopes are rollout stages with an exit condition; the Person scope of ADR 0236 is untouched; detailed by AIR-769 |
| 0224 (Russian-first metadata) | Retain | INV-10 |
| 0228 (per-Film isolation) | Retain | INV-15 |
| 0229 (ordinary prediction work uses the proven storage key) | **Supersede in part (proposed)** | The intent of D6-A (a first prediction without personal-rating history) stays; its ratings-index precondition and the "one proven existing storage key" bridge for historical holders are replaced by ownership by `film.id`, keeping its deferral-with-diagnostics safety for unproven states |
| 0078 decisions 1, 4, 5 (storage-key identities, whole-document queue replace, R2 immutable bodies) | **Amend or supersede in part (proposed)** | Current mechanism, classified transitional by decisions 2 and 8; the replacement clauses are proposed in AIR-768 and AIR-748. Marker, fencing, lease and hash-verification protections are preserved |
| 0084 decisions 1, 4, 5 (whole mutable documents, alias-keyed view, unchanged pipeline) | **Amend (proposed)** | Storage and authority mechanism only; explicit null versus unknown, independent fact semantics and the pipeline's fail-closed behaviour are preserved |
| 0222 decisions 1, 2, 4, 8 (coordination documents in D1, terminal disposition, manifest) | **Amend (proposed)** | Mechanism only; atomic terminal dispositions and the operation-history and authority fences are preserved |
| 0230 (Events publication index) | **Retain as the current binding contract; not endorsed as the target.** Amend or supersede (open) | The D1 index for order and uniqueness is binding until amended. The R2 payload split and CAS-replaced payloads are challenged by INV-11; the amendment belongs to the independent Events stream and needs its own owner-approved record. ADR 0233 independent failure semantics stay until explicitly changed |
| 0232 (Watchlist admission wakes Discovery) | Retain the outcome; classify the mechanism as transitional | Preserve the AIR-697 ten-minute ceiling and its safety. The pending handoff, watermark and acknowledgement of decisions 1 to 3 and 6 are re-evaluated under compute-first rather than retained automatically; priority, not eligibility |
| 0234 (identity-work inventory evidence) | Retain | Evidence rule unchanged |
| 0236 (Canonical Person) | Retain | Not reopened |
| 0184 (confirmed Letterboxd claim and its claim-planner ledger amendment) | Retain | INV-15 |

### 10. Staging

Foundation, then domain migrations, then retirement, then product acceptance. Each stage is a set of atomic cards registered at roadmap reconciliation after this ADR is decided; this record registers none and grants no GO.

1. **Foundation.** Reconcile with AIR-749 (actual state, reachability, the Predictions metadata lead). Typed external-id state and admission convergence. Direct indexed seams for `getById`, `getByLID`, `getByTmdbId`. Canonical title and search contract definition.
2. **Domain migrations**, one domain at a time, smallest coupling first, each with its own ADR where a material decision remains: prediction ownership (AIR-768), universal enrichment coverage (AIR-769), availability and EPG relating to `film.id` at write, personal-fact attribution, title and search consumers, Events title at read.
3. **Retirement** per decision 8, each path with bounded parity, a cutover and rollback boundary, and operational proof.
4. **Product acceptance** by the scenarios of decision 11 on natural runs and recorded owner acceptance.

Every production step (schema apply, backfill, activation, flag, Task) needs its own operation-specific owner authorization under [L0 to L3](../process/authorization-and-escalation.md). Accepting this ADR authorizes the design and its domain ADRs, not a production operation.

### 11. Invariant and acceptance matrix

Each scenario is proved by tests on the real schema first and by a bounded read-only observation or a natural run where production behavior is claimed.

| Scenario | Invariant | Proof |
| --- | --- | --- |
| The same Film is returned through its Letterboxd id and its TMDB id | INV-1 | Test: three lookups return one `film.id`; redirect after a merge resolves to the survivor |
| A temporary lookup failure creates no second Film | INV-2 | Test: failure injected at admission leaves one `film.id` and a pending work item; replay converges |
| A proven absence of a TMDB id admits under the existing rule; a failure or conflict does not | INV-2, INV-12 | Test per state |
| A prediction is read and written for a Film with no rating | INV-5, INV-6 | Test with no personal fact and no show |
| An EPG update changes priority and availability and no model input | INV-7 | Test: metadata unchanged by a republish; model input digest unchanged |
| A metadata update is visible with no EPG republication | INV-7 | Test: canonical write only, consumer shows the change |
| Aliases and title agree across main page, Film page, Admin and Events | INV-10, INV-11 | One fixture, every consumer |
| Search finds a Film with no membership, show or rating, one result per Film | INV-10 | Test and permalink read |
| All admitted Films are covered by every applicable lifecycle process | INV-9 | Coverage query over Films, with named exclusions and reasons |
| Merge and conflict history is preserved | INV-12 | Test: evidence and redirects intact; split restores ownership |
| Selecting N Films does not read the whole collection | INV-14 | Query-plan or statement-count test |
| Persisted state is justified | INV-8 | Each persisted state names reason, owner, consistency rule and retirement |
| After retirement no ordinary runtime path depends on a legacy owner | INV-13 | Reader and writer inventory with zero hits, then a bounded observation |
| An absent or unknown fact is not reported as the other | INV-5 | Test per domain |
| Events keep publication order, identity and idempotent recovery after a crash at any point | INV-11 | Test per Event type, including late publication chronology and a repeated writer |
| A legitimate Event update (a per-type lifecycle mutation) leaves the historical content intact | INV-11 | Test per updating type |
| `watched:false` is never inferred from a missing Diary entry; an indexed empty result is `absent` only in the owning domain | INV-5 | Test per domain |
| Two absent external ids never admit a Film; one verified identity is required | INV-2 | Test over the admission states |
| Existing safety semantics still hold | INV-15 | The existing suites for ADR 0228, ADR 0184 and the AIR-697 contract stay green |

### 12. Reconciliation with the accepted AIR-749 audit, and unknowns

The [accepted audit](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md) (baseline `e91c8b8`, offline and code inspection) is the approved input. Its findings carried here: Predictions model input comes from the programme copy or admission payload (F1); no search over canonical Films; no audited selection path enumerates the canonical Film table; one producer path can create a Film outside admission; Ratings and Letterboxd documents are whole JSON documents in D1; the Events storage and delivery split is an open architectural question, not a conforming retain. It found no competing live R2 Film or Person fact authority in the healthy paths and rates global-catalog readiness as not demonstrated.

Historical evidence versus current main: the audit pins `e91c8b8`. Since then `main` also carries the isolation of unapplied migrations from the active chain and the inert Canonical Person schema with dormant repositories (ADR 0236 S1); neither is runtime behavior or a live cutover, and this ADR names no migration number.

Not established, and not assumed:

- The production size of the published EPG document and the live marker, flag, control-row and count state (offline audit; markers are read live).
- The Events questions the audit lists (payload size distribution, writer mutability by type, reference-before-payload need, read cost, recovery asymmetry); they need an owner-agreed research brief and belong to the Events stream.
- Whether the Ratings link index and the prediction storage keys hold unattributed or conflicting facts, and how many.
- The detailed personal-facts domain model, its reconciliation and migration order (domain ADR at roadmap reconciliation).

Where a later finding contradicts a row of decision 2 or 8, the row is corrected before acceptance, not the finding.

## Alternatives considered

- **Document-first or competing authorities as an equal target** (keep per-domain documents and aggregate parity), including whole JSON documents in D1 as the end state for Ratings and Letterboxd. Rejected by the approved intent and the strategic direction; a bounded keyed-document stage survives only as a proven, bounded transition.
- **One mandatory shared aggregate** for every read. Rejected: a required aggregate re-creates whole-collection reads and a second consumer-facing authority; direct indexed reads are the contract (ADR 0216 stays an optional composition).
- **Amend every Accepted ADR in place.** Rejected by the supersession policy; amendments go through explicit owner-approved records (decision 9).
- **Split into one ADR per principle.** Rejected: the principles are tested together (for example "prediction without rating" needs INV-4, INV-5 and INV-6), and a single contract keeps the domain ADRs consistent.

## Consequences

Domain ADRs and cards have one contract to be reviewed against, and the architecture review checks have normative text to cite. Cost: clauses of seven Accepted records (ADR 0154, 0216, 0219, 0229, 0078, 0084 and 0222) are proposed for amendment or partial supersession by the decision 9 dispositions, and ADR 0230 remains an open amend-or-supersede question; none of these takes effect until its own explicit owner-approved record. In addition, the prediction and personal-facts domains need attribution to `film.id`, and the retirement list adds delivery work that is not feature work. Risks: attribution at write needs a safe historical reconciliation path (decision 3 and 4) that is large and must stay lossless; the staged order must not leave two live owners of one fact (INV-13 and the per-domain gates). Nothing here changes runtime behavior until the domain ADRs and their cards are delivered and separately activated.

## Recovery and migration boundary

This record is documentation only. Reverting it is an ordinary reviewed documentation revert and changes no data. It authorizes no schema apply, backfill, flag, Scheduled Task, Access change, cutover, retry or lease reset. A later domain migration has its own recovery boundary; a code rollback never reverts D1 or R2 data or markers.

## Evidence

- **Original decision:** [AIR-771](https://trello.com/c/JfHNRgxJ) handoff of 4 December 2026; strategic direction in [AGENTS.md](../../AGENTS.md).
- **Implementation:** none.
- **Dated verification:** the accepted [AIR-749 audit](https://github.com/vladimino/iptv-watchlist/blob/02515ef014efc843f450354811a92cff2e63b372/docs/evidence/architecture/air-749-d1-native-architecture-audit-2026-12-04.md) (offline and code inspection at `e91c8b8`; no production readback). The matrix cites documented contracts and that audit, not production state.
- **Uncertainty:** decision 12.

## Follow-ups

Roadmap reconciliation and registration of atomic cards after the owner's decision. The frozen domain ADRs ([AIR-768](https://trello.com/c/rYrPyzwa), [AIR-769](https://trello.com/c/z96Skw6c)) receive detailed contracts against this record. The AIR-749 audit report reconciles decision 2 and decision 8.
