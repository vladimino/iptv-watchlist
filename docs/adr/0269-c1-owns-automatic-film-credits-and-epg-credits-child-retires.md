# ADR 0269: Catalog Enrichment owns automatic Film credits; the EPG `film_credits` child retires by lifecycle transfer, not census pair-parity

**Status:** Accepted
**Original decision date:** 2026-12-21 (Europe/Madrid; Product Owner concept C + C-gap on [AIR-817](https://trello.com/c/Rqg2B3EJ#comment-6b29368d94a678753d4502cb); final ADR acceptance option C + C-gap ~16:49 Europe/Madrid)
**Recorded at:** 2026-12-21
**Approval source:** [Product Owner Accepted, option C + C-gap, 21 December 2026 ~16:49 Europe/Madrid](https://github.com/vladimino/iptv-watchlist/pull/1827#issuecomment-7917877290). Authorizes the agreed documentation and the accepted implementation of occupancy resolution and the required-child helper; it authorizes no production retirement, writer switch, census, flag, Task, Access or D1/R2 write.
**Related work:** [AIR-817](https://trello.com/c/Rqg2B3EJ) (D8b); neighbours that stay independent: [AIR-818](https://trello.com/c/FRFgtI1w) (D8c metadata), [AIR-897](https://trello.com/c/vdnOqIlv) (predictions O2/X2), [AIR-711](https://trello.com/c/f4Q3DTBX) (Stage 1 held)
**Supersedes:** None. It **amends** the D8b credits-retirement criterion of [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md); the required-child set of [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) decisions 9 and 11 and [ADR 0266](0266-producer-identity-quarantine-and-same-generation-repair.md) decision 3; the repair-lite plan shape of [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) as qualified by 0266; and [ADR 0211](0211-catalog-enrichment-producer.md) decision 2 mixed-occupancy freeze (“both namespaces → no credits written”; source never reopened for extras of another namespace). ADR 0219’s one-namespace **write** rule is unchanged.
**Superseded by:** None
**Amendment:** 2026-12-24, TMDB is the primary credits source (**Accepted**, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2192#issuecomment-8043855211)); see [the amendment](#amendment-2026-12-24-tmdb-is-the-primary-credits-source). It replaces the source preference of Decision 4.1.

## Context

Confirmed on `main` at origin `2d45ca5f` (21 Dec 2026), with the one production credits census of 21 Dec 2026 01:53–02:04 Europe/Madrid on checkout `2ece1f9f` (cohort 15 873, catch-up closed). No second census is run for this record.

1. **Two automatic Film-credits writers.** Catalog Enrichment (C1) and the EPG Producer `peopleOf` / `film_credits` unit both upsert missing `film_person_credit` rows add-only through `mutateFilm`. Neither deletes or renumbers. Person units (`person_mutation`, `person_state`) are a different responsibility and stay with the Producer under ADR 0236 / 0242.

2. **ADR 0244 D8b currently gates retirement on pair-parity.** The writer table says “Film credits retire after C1 `credits` parity with full supported credits and Person fairness”. The census engine therefore hard-sets `claims.liveParity` and `claims.retirementReady` to `false` even on an `immutable_replica`. That is evidence, not an automatic GO/NO-GO.

3. **The census is not a vanishing residual.** Observed classes: `plan_current` 12 242; `plan_resumable` 1 992; `pending_no_expected:due` 1 225; `typed_gap:credits_other_namespace` 405; `plan_incomplete:untyped_outcome` 7; `identity_conflict` 2; extras 51 pairs on 34 `plan_current` TMDB Films plus two extra resumable TMDB actors. Ordinary due/retry is the 3 217 resumable + pending-due Films. Waiting for every class to become `plan_current` with exact pair parity is not a delivery plan.

4. **Wiring, settlement and repair still require the credits child.** `PRODUCER_WIRING.epg_commit.requires` is `film_facts`, `person_mutation`, `person_state`, `film_credits`. ADR 0228 decision 9 settles a `film_identity` row only after every required write (`film_facts`, credits, persons) has a receipt or verified no-op. ADR 0266 repair-lite applies `film_facts` and dependent person/credits; a `film_credits` failure leaves the obligation live. `liveCoverageObligations` already counts only `film_facts` and `film_identity` (`COVERAGE_KINDS`); credits are not coverage. Retiring the child while it remains required would freeze identity settlement. Changing `requires` while the child is still the only credits path would drop Films that have no C1 path.

5. **Mixed-namespace occupancy is a planning freeze, not a terminal typed state.** `Plan.creditSource` inspects **all** stored `film_person_credit` person ids. When those ids span both `letterboxd` and `tmdb`, the plan is `credits_other_namespace` / `complete_with_gaps` and C1 fetches nothing. Add-only extras are preserved, so occupancy stays mixed unless the freeze is lifted. Naming the census class is not a resolution mechanism.

6. **D8c / AIR-818 and Person units are out of this record.** EPG `film_facts` metadata/`sync` retirement stays AIR-818. Person mutation and state stay. AIR-711 Stage 1, migration 0060 and `repaired` Events stay held.

Owner concept direction (21 Dec 2026, Europe/Madrid): option **C** (transfer Film credits responsibility to C1 when lifecycle and repair coverage is proven and existing credits are preserved) plus **C-gap** (the 405 mixed-namespace typed gap does not block retirement; it remains visible and resolvable; it is not a permanent exclusion). Strict pair-parity (option A) was not selected.

## Decision

**Scope.** Automatic Film credits only. Person units, EPG availability, `film_facts` metadata, owner credits commands and stored extras are out of the retirement.

### 1. C1 is the sole automatic Film-credits writer after retirement

After the production retirement named in Recovery, C1 is the only automatic writer of `film_person_credit`. The EPG Producer no longer emits `film_credits` units. Existing rows are preserved (add-only; no DELETE, no renumber, no second credits table). Person fairness stays the existing C1 credits drain, not a new queue.

Until Recovery step 2, both writers remain add-only. Occupancy resolution (Decision 4) may go live in the implementation slice without retiring EPG emission. Current runtime: Recovery step 2 has set `EPG_FILM_CREDITS_RETIRED=true`; C1 is the only automatic writer.

### 2. D8b criterion is lifecycle transfer, not census pair-parity (amends ADR 0244)

Replace the D8b credits row of ADR 0244:

| Path | Disposition | Evidence before retiring |
| --- | --- | --- |
| EPG credits from `peopleOf` (`film_credits`) | Retire the child; C1 owns automatic Film credits; Person units remain under ADR 0236/0242 | Lifecycle coverage of every residual class (Decision 5); occupancy resolution (Decision 4); identity settlement and repair-lite no longer require `film_credits` (Decision 3); existing credits preserved |

The D8b delivery-graph row becomes: “C1 credits lifecycle transfer and EPG `film_credits` child retirement (this record); census is AIR-897 evidence, not the gate”. D8c (metadata input + remaining ADR 0228/0238 `film_facts` predicates) stays AIR-818 and still follows D7, D8a and this D8b.

`claims.liveParity` / `claims.retirementReady` stay `false` in the census engine. The one already-run production census is passed to AIR-897 as **O2 with gaps**, not as parity PASS. There is no second census, no new card, flag or queue.

### 3. One wiring, settlement and repair-lite slice (amends ADR 0228 / 0238 / 0266)

The required children of a `film_identity` obligation and of `epg_commit` after retirement are:

- `film_facts` (still EPG; metadata retirement is AIR-818)
- `person_mutation`
- `person_state`

`film_credits` is **not** a required child. `liveCoverageObligations` is unchanged (`film_facts` | `film_identity`). Ordinary credit/person errors of a pass that still emitted `film_credits` keep today’s semantics until emission stops.

Repair-lite (ADR 0266 decision 3, on the ADR 0238 ticks) applies `film_facts` and dependent **person** units for newly resolved targets, then settles `film_identity` `prerequisite_resolved`. A `film_facts` or person-unit failure still blocks that obligation. A missing or failed `film_credits` unit does not.

In-flight: a live `film_credits` result of a pass that still listed the kind is settled by the existing receipt protocol (applied, verified no-op, or `left_plan` once the kind is absent from the newer plan). It is not converted into a coverage obligation and not retried as a required child.

**Atomicity of the production switch.** `epg_commit.requires`, repair-lite/settlement required children, and `peopleOf` emission of `film_credits` change together. There is no window in which `requires` names a retired child, and no window in which the child is dropped from requires while it is still the only automatic credits path for a class that Decision 5 says C1 covers. Occupancy resolution (Decision 4) may be live before that switch.

ADR 0228 decisions 9 and 11 (“every required write (`film_facts`, credits, persons)”) are amended to (`film_facts`, persons) for the required-child set. Credits of the Film after retirement are C1’s. Decision 6 coverage is not extended to credits. AIR-711 Stage 1 stays held.

### 4. Namespace-gap resolution is a planning rule, not a terminal class

`typed_gap:credits_other_namespace` is a **visible, resolvable** state. It does not block D8b retirement and is not a permanent exclusion (C-gap).

**Mechanism (implementation after Accepted; not this docs PR):**

1. **Source choice** for a C1 credits plan is derived from applicable anchors (trusted Letterboxd and/or TMDB claims) and any already-published C1 expected set for this Film, **not** from mixed occupancy of stored extras. Preference among applicable sources stays the existing one: Letterboxd when that source is applicable, otherwise TMDB.
2. A published C1 expected set of one source is not silently switched to the other because extras of the other namespace exist. Anchor or applicability change still stale-plans through the existing `check_anchors` / `plan_stale` path.
3. C1 **upserts missing pairs of the chosen source** add-only. Stored pairs of the other namespace remain extras. Nothing is deleted.
4. Census reporting: mixed occupancy plus **no** current C1 plan of one source stays `typed_gap:credits_other_namespace`. Once C1 holds a current (or resumable) plan of the chosen source, other-namespace pairs are extra counts on that plan, not a write freeze.

This amends [ADR 0211](0211-catalog-enrichment-producer.md) decision 2 occupancy freeze only for mixed stored extras. It does not reopen a current single-source plan without an anchor/applicability change. ADR 0219’s one-namespace write rule stays.

```mermaid
flowchart TD
    stored["Stored film_person_credit rows"] --> mix{"Both namespaces present?"}
    mix -->|"no"| choose["Applicable source from anchors"]
    mix -->|"yes"| vis["typed_gap visible until one-source plan"]
    vis --> choose
    choose --> plan["C1 expected set of one source"]
    plan --> write["Add-only upsert of missing pairs"]
    write --> extras["extras on that plan not a freeze"]
```

### 5. No residual class loses a further enrichment path

Every class of the one production census keeps a C1 or identity path after EPG `film_credits` emission stops. None is settled as done by this record.

| Class | Count (21 Dec 2026 census) | Path after retirement | Not this path |
| --- | --- | --- | --- |
| `plan_current` | 12 242 | C1 refresh/recheck of the published source; extras stay extras | EPG credits writer; pair-parity GO |
| `plan_resumable` | 1 992 | C1 drain continues remaining slots | Zero-gate; new queue |
| `pending_no_expected:due` | 1 225 | C1 due work publishes an expected set | Wait for residuals to vanish |
| `typed_gap:credits_other_namespace` | 405 | Decision 4: C1 still plans the preferred applicable source; extras remain visible | Permanent exclusion; DELETE extras |
| `plan_incomplete:untyped_outcome` | 7 | Film stays eligible; map the reason onto the closed vocabulary or reopen as due so the row joins a typed class | Terminal `untyped` sink |
| `identity_conflict` | 2 | Existing `identity_disagreement` / `film_identity` isolation; credits part ineligible until identity repair | A second Film; skip-without-obligation |
| extras (51 pairs / 34 `plan_current` TMDB + 2 resumable TMDB actors) | preserved | Stay stored; counted; do not freeze writes | Required-child of identity |

Ordinary due/retry (3 217) drains on C1. Coverage counts do not move because credits were never in `COVERAGE_KINDS`.

```mermaid
flowchart LR
    c1["C1 credits unit"] --> store[("film_person_credit add-only")]
    epgCred["EPG peopleOf film_credits"] -.->|retires after D8b GO| store
    epgPerson["EPG person_mutation and person_state"] --> person[("person")]
    epgMeta["EPG film_facts metadata"] -.->|D8c AIR-818| meta[("film_metadata")]
    avail["EPG availability"] --> facts["film_facts remaining"]
```

```mermaid
flowchart TD
    id["film_identity obligation"] --> facts["required: film_facts"]
    id --> pers["required: person units"]
    id -.->|not required after D8b| cred["film_credits"]
    cred --> c1["C1 drain and Decision 4"]
```

### 6. What is not decided

- AIR-818 / D8c metadata retirement and any remaining `film_facts` predicate change for that slice.
- Person-unit retirement, a second credits store, DELETE of extras, a new flag, queue, scheduler or Trello card.
- AIR-711 Stage 1, migration 0060, `repaired` Events.
- Predictions X2 / G6 / G7 closure; AIR-897 receives O2-with-gaps only.
- Any production census, writer disable, or production retirement GO.

## Alternatives considered

- **A — strict pair-parity before retirement.** Rejected by the owner. The census is `observed`, `liveParity` is hard-false, and mixed extras plus ordinary due work do not vanish by waiting. A parity GO would stall D8b on a metric the engine is built never to claim.
- **C-hold — keep the EPG child until every typed gap is gone.** Rejected. C-gap says the 405 remain visible and resolvable; they must not block the transfer once Decision 4 exists.
- **Global zero of ordinary due/retry.** Rejected. Due work is C1’s job, not a retirement gate.
- **Retire `film_credits` from `requires` without a C1 path for every class.** Rejected. Identity repair would settle while mixed-namespace Films had no further writer.
- **Stop `peopleOf` emission while `requires` still lists `film_credits`.** Rejected. Settlement would block on a retired child.
- **Wait for AIR-818 metadata retirement.** Rejected. Credits child, `requires`, repair-lite and settlement are one AIR-817 slice; metadata stays AIR-818.
- **New flag or queue for leftover credits.** Rejected. One mechanism: C1 due/retry plus identity isolation already on the two-minute tick.

## Consequences

- C1 becomes the automatic credits lifecycle, including Films that today sit in `typed_gap` because extras froze `creditSource`.
- EPG keeps availability, `film_facts` (until AIR-818) and Person units. Identity isolation and repair-lite continue without a credits child.
- AIR-897 consumes the existing census as O2 with gaps. Predictions must not treat that report as credits-complete.
- Implementation after Accepted needs no extra Implementation GO (AGENTS.md). Production retirement of EPG `film_credits` emission remained a separate owner GO. This Accepted record authorized the implementation slice, not that GO. Owner GO 21 Dec 2026 ~18:26 Europe/Madrid authorized Recovery step 2.
- Occupancy resolution changes planner behaviour; it must be proven offline against mixed-namespace fixtures before the production retirement GO.

## Recovery and migration boundary

Docs only in the pull request that introduces this record. Reverting the docs restores the ADR 0244 D8b parity sentence.

After Accepted:

1. **Implementation (AIR-817, authorized by Accepted ADR).** Occupancy resolution (Decision 4) and the new required-child helper with tests. EPG `film_credits` still emitted and still listed in `epg_commit.requires` until step 2. No new flag. Delivered on [PR #1832](https://github.com/vladimino/iptv-watchlist/pull/1832) (`6629b923`).
2. **Production retirement (separate owner GO, same card).** One activation removes `film_credits` from `epg_commit.requires`, from repair-lite/settlement required children, and from `peopleOf` emission together by flipping `EPG_FILM_CREDITS_RETIRED`. Dual writer ends. Stored credits stay. Owner GO 21 Dec 2026 ~18:26 Europe/Madrid.

Code rollback after step 2 restores EPG emission only for new passes; stored C1 writes remain. No D1 apply, flag, Task, Access or census is authorized by this record.

## Evidence

- **Original decision:** owner C + C-gap on [AIR-817](https://trello.com/c/Rqg2B3EJ#comment-6b29368d94a678753d4502cb); concept inventory [AIR-817 comment](https://trello.com/c/Rqg2B3EJ#comment-6b2934d49956d19a5d5f211e).
- **Implementation:** occupancy resolution (Decision 4) and the required-child helper (`src/canonical-producer-required-children.js`) are the AIR-817 code slice. Offline proof: [AIR-817 occupancy-resolution helper](../evidence/catalog-enrichment/air-817-occupancy-resolution-helper-offline-2026-12-21.md). Recovery step 2 flips `EPG_FILM_CREDITS_RETIRED` so `film_credits` leaves `epg_commit.requires`, repair-lite/settlement and `peopleOf` emission together. Offline proof: [AIR-817 EPG film_credits retirement](../evidence/catalog-enrichment/air-817-epg-film-credits-retirement-offline-2026-12-21.md).
- **Dated verification:** one production census 21 Dec 2026 01:53–02:04 Europe/Madrid, checkout `2ece1f9f`, catch-up closed; engine pins [AIR-817 D8b envelope](../evidence/catalog-enrichment/air-817-d8b-production-envelope-offline-2026-12-21.md); offline engine [AIR-962](../evidence/catalog-enrichment/air-962-credits-parity-census-offline-2026-12-16.md); residual-path note [AIR-817 D8b lifecycle transfer](../evidence/catalog-enrichment/air-817-d8b-lifecycle-transfer-2026-12-21.md). Wiring read from `src/canonical-producers.js` (`epg_commit.requires`), `src/canonical-producer-workflow.js` (repair-lite), `src/canonical-producer-store.js` (`COVERAGE_KINDS`), `src/catalog-enrichment-plan.js` (`creditSource`).
- **Uncertainty:** live residual counts after the 21 Dec census (no second walk); whether any of the 7 untyped outcomes already match a closed-vocabulary synonym in code not exercised by the census; in-flight `film_credits` receipts at the future retirement instant.

## Follow-ups

- AIR-818 D8c metadata; AIR-897 O2-with-gaps (not PASS); AIR-711 remains held.

## Amendment 2026-12-24: TMDB is the primary credits source

**Status:** Accepted 2026-12-24 by the Product Owner. **Approval source:** [PR 2192 comment](https://github.com/vladimino/iptv-watchlist/pull/2192#issuecomment-8043855211).

**Decision.** For a Film with a trusted, non-conflicting, unretired TMDB **movie** id, TMDB is the primary credits source. Its credits do not wait for Letterboxd: neither for the Letterboxd page nor for the recorded agreement. A known identity disagreement still stops the Film. This replaces "Letterboxd when that source is applicable, otherwise TMDB" (Decision 4.1) and the agreement gate of [ADR 0211](0211-catalog-enrichment-producer.md) decision 2 for TMDB credits only. Core fields and titles are unchanged.

Letterboxd remains the credits source:

- where TMDB is not applicable: no TMDB movie id. A TMDB **TV** id is not an enrichment anchor ([ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md), [ADR 0283](0283-a-tmdb-tv-film-links-letterboxd-and-tmdb-persons.md)), so such a Film behaves as before;
- where Letterboxd has already answered with credits for the Film (a published plan, credits this producer wrote, or a settled row beside stored Letterboxd credits). The credits are not replanned and the choice does not move back. A row settled on an empty list is not an answer;
- where the TMDB answer is a **verified empty** credit list: the TMDB row settles as `complete_with_gaps` / `tmdb_no_credits` and the Letterboxd row reopens. This minimal fallback is an engineering reading of "TMDB not applicable".

An **unreadable** TMDB credit list, a failed answer or a transport failure has no fallback: the TMDB row backs off and is rechecked.

**Rows already typed `not_applicable` / `other_credit_source` or `credits_namespace_not_applicable`.** No migration, manual write or scan. Such a Film is picked through its own due rows (normally the Letterboxd credits row), and that step reopens the TMDB row, epoch-fenced. A Film with no due row is not revisited, whatever its rows say (kept Letterboxd credits, an empty list, or none). While a Letterboxd failure, transport included, holds the core, the TMDB core row waits for the same retry (a transport failure never parks a Watchlist first core), so TMDB is not asked again on every core turn.

**Writes and order.** Add-only, as before. Stored Letterboxd credits stay and keep their ordinals; missing TMDB pairs are appended after the highest ordinal of their role, so legacy entries are listed first.

**Identity risk.** TMDB credits are written on the trusted TMDB id before the Letterboxd page has agreed with it. Writes are add-only, so if a later page answer shows a disagreement, those credits and Persons stay until corrected separately.

**Person linking.** [ADR 0276](0276-same-film-original-name-links-letterboxd-and-tmdb-person.md) also runs when TMDB is the chosen source and the Film already stores Letterboxd credits (or a link is pending): otherwise one human would have two cards on one Film. The step asks the Letterboxd page too, and needs both lists. A page that fails or backs off holds back no TMDB write; the last TMDB credits row stays `due` (`name_link_pending`) and is retried on the ordinary ladder. A permanently missing page is rechecked at most about once a day.

**Consequences.**

- A Person known only from a Letterboxd credit on another Film and the same human in a TMDB cast are two Persons until a link finds them, so duplicate cards can appear. A Film with no stored Letterboxd credit is not linked.
- Full TMDB casts add many Persons, which then enter Person enrichment.
