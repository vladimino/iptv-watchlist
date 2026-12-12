# ADR 0255: A historical inferred Letterboxd↔TMDB pair is accepted as a trusted claim by one versioned rule, recorded as accepted inference and never as upstream proof

**Status:** Proposed  
**Original decision date:** pending (Product Owner decision required before merge)  
**Recorded at:** 2026-12-12, from `main` `3683536` (code and documents read at that head; no production readback, no upstream call)  
**Approval source:** not documented (pending the ADR-specific Product Owner disposition; the owner's 12 Dec 2026 instruction to *revisit* ADR 0241 decision 4 is a direction, not this decision)  
**Related work:** [AIR-929](https://trello.com/c/3k867meK) (this record); [AIR-775](https://trello.com/c/JrqUlFXd) and [AIR-829](https://trello.com/c/cBHFpMrP) (delivered [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) and [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md)); [AIR-902](https://trello.com/c/4JlUjOvZ) (Personal baseline import and its RCA); [AIR-910](https://trello.com/c/sLdjAMQB) (S6 and S9/S10 consumers); [AIR-388](https://trello.com/c/fFvwYLjM) (the original pragmatic decision)  
**Supersedes:** None. It **amends** the *inferred pairs* clause of ADR 0241 decision 4 for one class of data (decision 1 below) and retains every other clause; the amend/retain table lists each record  
**Superseded by:** None

## Context

Confirmed facts, from the card and the AIR-902 RCA (aggregated, no identifiers): 1,785 legacy Letterboxd↔TMDB pairs exist whose TMDB movie is already a canonical Film with a **trusted TMDB claim**, and **none** has a trusted Letterboxd claim. Because Personal attributes only through trusted Film claims ([ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decision on baseline conversion), 3,570 of 3,948 personal observations (90.4%) and 1,785 history entries stay `pending`. This is the designed result of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 4, which made every inferred pair a *candidate* that settles only when its **original code is itself verified** by the LID-first proof.

That requirement cannot be met for the historical population in practice. The only source of a verified pair for an old export code is the `boxd.it` page behind a Cloudflare challenge ([AIR-185](https://trello.com/c/PKvrDGKZ) found no verified decision; the resolve-or-import route of ADR 0241 slice S4 is dormant and needs a separate authorization of an upstream side effect). The owner had already approved the pragmatic alternative on 2026-11-08 ([ADR 0104](0104-inferred-letterboxd-identity.md): chance of collision negligible, fixable per film, no defensive machinery that only gets in the way). ADR 0241 retired the *effects* of that decision (trusted claim and pre-canonical link) without measuring a false-match rate, and no such rate exists. The RCA counts are not a false-match measurement either.

Confirmed in code and documents at `main` `3683536`: the criteria of ADR 0104 decision 1 are implemented and tested (`tests/letterboxd-inferred.mjs`, the matcher of the [export contract](../reference/integrations/letterboxd-export.md)); the trusted-claim writer `film_external_ids` in `addOnly` mode with the planner proof, write-time fence, readback, ledger veto and revocation exists for a different proof class ([ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md), `src/canonical-letterboxd-claim.js`); the evidence ledger already carries `method = title_year`, route, and a proof-rule version and digest ([ADR 0213](0213-film-identity-evidence-ledger.md), [ADR 0215](0215-identity-evidence-full-model.md)); `film_external_id_one_trusted` already enforces one trusted owner per scheme and value. **Not established:** the actual share of the 1,785 pairs that satisfies every predicate below (the stored inferred marker is not proof of all criteria), and the real wrong-link rate.

## Decision

### 1. Scope: one class of data, existing Films only

The rule applies **only** to a **historical inferred pair**: a stored legacy pair of an original source Letterboxd code `A` (a Personal/Ratings record or archive entry already written before this record) and a TMDB movie `n` whose canonical Film already exists with a trusted `tmdb` claim. It attaches a Letterboxd claim to that **existing** Film. It never creates a Film, never admits anything, never starts an upstream call, and is not available to a new import, a live admission, Discovery or any TMDB-first input. Those keep ADR 0241 decisions 3 to 6 unchanged: a new inferred candidate settles only when its original code is verified; `proven_absent` stays disabled; a guessed title never becomes a new Film.

### 2. The rule `historical_inferred_v1`

A claim is written **only if every predicate holds**, evaluated by the planner **at write time** from stored data and never supplied by the caller (the same discipline as ADR 0184 decision 2). The stored `inferred` marker is an input to find candidates, **not** proof of any predicate:

1. the original code `A` is present in the stored source record (an item with an unknown or unproved original code stays `needs_review`);
2. the normalized stored export name equals the normalized stored **original** title of the TMDB movie `n` (an alias or localized title alone never qualifies) and the export year equals the movie's release year **exactly** (`year_drift`, `alias_title_only` and `missing_year` stay pending);
3. `n` is a **movie** (never a TV id) and is the **only** TMDB candidate by predicate 2 among stored records (one identity among all matching records, a namesake in another year being no ambiguity, as in ADR 0104 decision 1);
4. the Film owning `n` holds exactly one trusted `letterboxd` value or none; it holds **no different trusted `letterboxd` value**, and `A` is claimed by **no other Film**, no other export code claims `n`, and no stored link joins `n` to another Letterboxd id or `A` to another TMDB movie (competing LID/TMDB owners, competing export codes);
5. no ledger **veto or revocation** for `(A, n)` or either side and no **contradicting evidence** (a verified relation `A→n'` with `n'≠n`, or `n→B` with `B≠A`, in any source); and
6. the marker generation is `d1`/`open`, neither generation moves during the read, and the Film revision is unchanged at commit.

Anything else is a typed verdict (`pass`, `conflict`, `not_proved`) per ADR 0184 decision 3: only `pass` writes; a direct contradiction (predicates 4 or 5) is a `conflict` routed to the existing owner review; ambiguous or incomplete input stays **pending**, never a guess. The rule is a named, versioned, immutable artifact: a change of any predicate is `historical_inferred_v2`, not an edit.

### 3. What is written and what it means

The write reuses the existing fenced, receipted `film_external_ids` unit in `addOnly` mode (ADR 0184 decision 4): one `mutateFilm` batch with the marker generation, the Film revision CAS, the applied receipt, and the owner-set, single-valued-scheme and unique-owner assertions of ADR 0241 decision 5 **re-asserted inside the batch**. Provenance is fixed and explicit: `{source: historical_inferred, rule: historical_inferred_v1, tmdb: n, adr: 255}`, with one identity-evidence row (`relation = same_work`, `route = letterboxd_export_import`, `method = title_year`, the rule version and digest, the original export reference as `source_ref`). The claim is a normal **trusted** claim, so the canonical owner lookup, the claim reader and the Personal planner treat `A` and `n` as one Film **without any heuristic of their own** and without bypassing the planner. It is **never** marked upstream-verified: a reader that must distinguish proof strength reads the evidence `method` and the rule provenance, and the claim is never offered as a proof for admission of anything else, as a proof of absence, or as the basis of a new Film.

Trust is recorded as **accepted historical inference**, in a closed class that is separate from the authoritative upstream class. A later authoritative upstream proof for `A` (the LID-first proof of an existing admission path) behaves as follows: `n' = n` **adds** the upstream evidence beside the inference (the claim is unchanged; the Film then also reads as upstream-verified); `n' ≠ n` is a **conflict**: the inferred claim is withdrawn by the ledger's scoped withdrawal (never deleted), the evidence is retained, and the affected observations return to `pending` until the owner decides (decision 6).

### 4. No second authority, no new infrastructure

No new identity authority, resolver, queue, scheduler, table or migration is part of this decision. The schema is expected to be sufficient (existing claim, evidence and receipt tables). If implementation finds that the ledger cannot carry the rule version or the evidence class, that is a **finding returned to the owner before any schema is designed**, not an assumption made here. Personal consumes the claim through its existing attribution; it gains no inference code.

### 5. Applicability to the 1,785 pairs, and what needs new checking

The 1,785 count says only that the cohort exists. How many pairs pass each predicate is **unmeasured**: the planner's dry run (slice S9, decision 7) produces that accounting from stored facts, the existing frozen bundle (accessed only through the executor's agreed private context, never copied here) and Film-domain claims. **No new census, no mass upstream query and no arbitrary threshold** is required or created; a pair failing a predicate simply stays pending as today, which is the safe outcome. The existing evidence (the ADR 0104 matcher and its tests, the unique-owner index, the ledger veto) suffices to **accept** the rule; what remains genuinely unproven is the false-match rate, which the owner already declared acceptable (ADR 0104) and which is bounded by per-Film correction (decision 6). Selective upstream verification is reserved for the case where a **real contradiction** appears (a `conflict` verdict) or where a pair is ambiguous and the LID-first proof is anyway available through a normal live path; it is never a permanent gate on the whole population.

### 6. Correction, revocation and reassignment

A wrong claim is corrected **per Film and without loss**: the claim is withdrawn through the existing ledger scoped withdrawal (an auditable row, never a delete); every Personal observation attributed through it returns to `pending` with its claimed id and source reference, and the history stays append-only. Re-attribution to the correct Film is an explicit, owner-gated action over the same attribution path (the rating history, observations and lineage move by reference, never by rewriting). Film merge and split remain explicit, lossless and fenced ([ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 3). A revoked pair is recorded so that the rule does not re-attach it (predicate 5).

### 7. Delivery graph (no card is created, no migration number reserved by this record)

Offline and inert code comes first; every apply is owner-gated and separate.

| Step | Content | Prerequisite | Kind and boundary |
| --- | --- | --- | --- |
| H1 | the planner `historical_inferred_v1` over the ADR 0184 module: predicates, typed verdicts, provenance; the synthetic cases of the matrix below | this ADR Accepted | code, dormant; rollback = revert |
| S6 (narrowed) | the ADR 0241 S6 slice keeps only **new** inferred candidates (original-code verification, retired pre-canonical link effect); the historical class moves to H1/S9/S10 | H1 | activation, unchanged gate |
| S9 (extended) | the historical reconciliation dry run also evaluates `historical_inferred_v1` per pair and reports counts per verdict (`pass`, `conflict`, `not_proved` by predicate); read-only, stored data only | H1 | read-only first; no resolve-or-import |
| S10 (extended) | data apply of the `pass` set as one bounded cohort frozen by the S9 dry run, through the existing unit, with receipts and readback | S9, owner-approved L3 plan | owner-gated write; rollback = scoped withdrawal per claim, forward recovery |
| P (AIR-902 rebuild) | after S10, a **new** freeze, plan and package (the saved packages are preserved, not re-pinned); the baseline is create-only and the Personal import has not run, so no applied Personal row can diverge; attribution of the observations of every applied claim becomes `attributed` by the planner | S10, owner GO of the new freeze | existing AIR-902 gates unchanged |

The AIR-902 import stays not started until this record has an owner disposition; if it is Rejected, the saved packages stay as they are and the pending population continues to be accounted, never hidden. **Delivery of S10 is not authorized by acceptance**; its production apply needs its own owner-approved plan. Once data is applied, any later change of the planned Personal package goes through `planBaselineDelta` (digest-bound, plans nothing).

### 8. Amend and retain

| Record | Clause | Disposition |
| --- | --- | --- |
| [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) | decision 4, *Inferred pairs* (candidate-only and the retired pre-canonical effect) | **Amend for the historical class only** (decision 1 above). **Retain** for every new or live inferred candidate, an unknown or unproved original code, and an existing candidate Film attached to a new export code |
| ADR 0241 | decisions 3, 5, 6, 7 (owner sets, commit constraints, no `proven_absent` rule, ordered reservation) | **Retain**; the rule writes inside these constraints and enables no proof of absence |
| ADR 0241 | slices S6, S9, S10 | **Amend** as in decision 7; S4 (resolve-or-import) remains dormant and unrequired |
| [ADR 0237](0237-d1-native-target-architecture.md) | INV-2 (typed external-id state, positive absence) | **Retain**. A trusted claim now has two closed proof classes, authoritative upstream and accepted historical inference, distinguished by evidence method and rule provenance; unknown is never recorded as verified and absence is never inferred. The Product Owner's acceptance of this record is the explicit amendment the owner-approval rule requires for this wording |
| [ADR 0104](0104-inferred-letterboxd-identity.md) | decision 1 criteria | **Reused** as the source of predicates 2, 3 and 4; the original decision stays historical. Its trusted-claim effect is restored **only** by this rule, for the historical class; its pre-canonical link effect remains retired |
| [ADR 0105](0105-live-catalog-input-and-tmdb-search-admission.md) | bounded TMDB search and inferred admission | **Retain** the retirement; this record admits nothing |
| [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) | planner, write-time fence, readback, veto, revocation | **Retain**; the same module gains a second, explicit provenance class and its own planner entry |
| [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) | Personal attributes only through trusted claims; S9/S10 consumed, not gates | **Retain**; Personal needs no change, and legacy Personal stays authoritative |
| [ADR 0213](0213-film-identity-evidence-ledger.md), [ADR 0215](0215-identity-evidence-full-model.md) | evidence families and rule version | **Retain**; one more use of `title_year` with the rule version |

## Synthetic case matrix (to be implemented as fixtures of H1; none has been run)

| Case | Expected verdict |
| --- | --- |
| unique exact original title and year, `n` a movie, no competitor | `pass`: claim written, provenance `historical_inferred_v1`, evidence row written, readback confirms |
| same title and year on two movies | `not_proved` (ambiguous), pending |
| year off by one, or alias or localized title only | `not_proved`, pending |
| two export codes claim the same `n`, or `A` appears with two TMDB movies | `conflict`, owner review, nothing written |
| `n` already holds a different trusted `letterboxd` value, or the value is owned by another Film | `conflict`, nothing written |
| stale, revoked or contradicting evidence for the pair | `conflict` or `not_proved` per decision 2; nothing written |
| TV id | `not_proved` |
| two attachers race for the same `n` or the same `A` | exactly one wins at the fenced batch and the unique owner index; the other re-reads and becomes `conflict` or `already` |
| replay of the same plan | `already`: no write, no receipt, no revision |
| later authoritative proof `A→n'` with `n'=n` | evidence added, claim unchanged |
| later authoritative proof `A→n'` with `n'≠n` | scoped withdrawal, evidence kept, observations back to `pending`, owner review |
| correction and reassignment | rating history, observations and lineage preserved and re-keyed by reference; nothing deleted |

## Alternatives considered

- **A. Keep per-LID upstream verification (ADR 0241 as accepted):** rejected as the **only** path. It needs the blocked page or an authorized resolve-or-import side effect and leaves 90.4% of the cohort unattributed with no owner-visible cost bound. It remains the rule for all new inferred candidates and the arbiter of any contradiction.
- **B. This record: a narrow, versioned, predicate-bound historical rule** (recommended). Same owner lookup, no new authority, explicit provenance, per-Film correction.
- **C. Trust the stored `inferred` marker as a whole:** rejected. The marker does not prove that the year, original-title, uniqueness and absence-of-competitor predicates still hold today, and ADR 0241 correctly refused to treat it as proof.
- **D. Verify a sample or a risk-based subset by upstream and accept the rest:** rejected as a gate. It requires upstream capacity that does not exist, would introduce an arbitrary threshold and does not change what the rule can know.
- **E. Let Personal attribute by its own title/year heuristic:** rejected; it would create a second identity authority and bypass the planner.

No material fork is left for the owner beyond the disposition itself.

## Consequences

Advantages: the previously imported data regains practical value (up to the number of pairs that pass every predicate) with one existing writer and no schema; a contradiction is surfaced, never overwritten; correction loses nothing. Costs and risks: a small accepted chance of a wrong link (same original title and year, a type or year mislabel, a collision outside the old candidate set, a link or veto changed after the stored marker); visible through provenance, bounded by the predicates, and correctable per Film. The RCA does not measure a false-match rate and this record does not claim one. The class distinction adds a rule that every future reader of "trusted" must respect: strength is read from the evidence, never assumed.

## Recovery and migration boundary

This record is documentation only; reverting it is an ordinary reviewed documentation revert. It authorizes **no** production read or write, freeze or read export, upstream request, resolve-or-import, flag, Scheduled Task, Access change, migration, backfill, apply or cutover. Code of H1 is reversible by revert; claims written by a later owner-gated apply are not reverted by code rollback and are withdrawn per claim by the scoped withdrawal. The AIR-902 import and AIR-910 S6/S9/S10 follow their own gates; AIR-901 is independent.

## Evidence

- **Original decision:** the owner's instruction of 2026-12-12 on [AIR-929](https://trello.com/c/3k867meK) (a revisit with direction, not a decision on this text); the 2026-11-08 [AIR-388](https://trello.com/c/fFvwYLjM#comment-6af092e25b9e2259c53d3e52) decision quoted by ADR 0104.
- **Implementation:** none yet.
- **Dated verification:** offline reading of ADR 0104, 0105, 0184, 0213, 0215, 0241, 0246, the export contract, the Personal baseline runbook and `main` `3683536`; RCA counts as quoted on the card (aggregated). No production readback, no frozen-bundle read, no upstream call, no test run for the planned fixtures.
- **Uncertainty:** the pass rate of each predicate over the cohort; the true false-match rate; whether the ledger carries the rule version and class without a schema change; whether any applied Personal row already exists (the card states the import has not run, not re-verified live here).

## Follow-ups

On acceptance, register H1, the S9/S10 extension and the AIR-902 rebuild on their existing cards through the ordinary process; the Product Owner's ADR-specific disposition (Accepted or Rejected, with date and approval link) must be recorded here and in the [registry](README.md) before merge.
