# ADR 0255: A historical inferred Letterboxd↔TMDB pair is accepted as a trusted claim by one versioned rule, recorded as accepted inference and never as upstream proof

**Status:** Proposed  
**Original decision date:** pending (Product Owner decision required before merge)  
**Recorded at:** 2026-12-12, from `main` `3683536` (code and documents read at that head; no production readback, no upstream call)  
**Approval source:** not documented (pending the ADR-specific Product Owner disposition; the owner's 12 Dec 2026 instruction to *revisit* ADR 0241 decision 4 is a direction, not this decision)  
**Related work:** [AIR-929](https://trello.com/c/3k867meK) (this record); [AIR-775](https://trello.com/c/JrqUlFXd) and [AIR-829](https://trello.com/c/cBHFpMrP) (delivered [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) and [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md)); [AIR-902](https://trello.com/c/4JlUjOvZ) (Personal baseline import and its RCA); [AIR-910](https://trello.com/c/sLdjAMQB) (S6 and S9/S10 consumers); [AIR-388](https://trello.com/c/fFvwYLjM) (the original pragmatic decision)  
**Supersedes:** None. It **amends** the *inferred pairs* clause of ADR 0241 decision 4 for one class of data (decision 1 below) and the exact clauses of ADR 0184, 0213, 0215 and INV-2 listed in decision 9; every other clause is retained  
**Superseded by:** None

## Context

Confirmed facts, from the card and the AIR-902 RCA (aggregated, no identifiers): 1,785 legacy Letterboxd↔TMDB pairs exist whose TMDB movie is already a canonical Film with a **trusted TMDB claim**, and **none** has a trusted Letterboxd claim. Because Personal attributes only through trusted Film claims ([ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decision on baseline conversion), 3,570 of 3,948 personal observations (90.4%) and 1,785 history entries stay `pending`. This is the designed result of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 4, which made every inferred pair a *candidate* that settles only when its **original code is itself verified** by the LID-first proof.

That requirement cannot be met for the historical population in practice. The only source of a verified pair for an old export code is the `boxd.it` page behind a Cloudflare challenge ([AIR-185](https://trello.com/c/PKvrDGKZ) found no verified decision; the resolve-or-import route of ADR 0241 slice S4 is dormant and needs a separate authorization of an upstream side effect). The owner had already approved the pragmatic alternative on 2026-11-08 ([ADR 0104](0104-inferred-letterboxd-identity.md): chance of collision negligible, fixable per film, no defensive machinery that only gets in the way). ADR 0241 retired the *effects* of that decision (trusted claim and pre-canonical link) without measuring a false-match rate, and no such rate exists. The RCA counts are not a false-match measurement either.

Confirmed in code and documents at `main` `3683536`: the criteria of ADR 0104 decision 1 are implemented and tested (`tests/letterboxd-inferred.mjs`, the matcher of the [export contract](../reference/integrations/letterboxd-export.md)); the trusted-claim writer `film_external_ids` in `addOnly` mode with the planner proof, write-time fence, readback, ledger veto and revocation exists for a different proof class ([ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md), `src/canonical-letterboxd-claim.js`); the evidence ledger already admits `method = title_year` and `source_scope`/`source_root` encodings, and records an inferred export as a live `restricts / title_year_search` row that the current reduction does not let `title_year` lift ([ADR 0213](0213-film-identity-evidence-ledger.md), [ADR 0215](0215-identity-evidence-full-model.md)); `film_external_id_one_trusted` already enforces one trusted owner per scheme and value. **Not established:** the actual share of the 1,785 pairs that satisfies every predicate below (the stored inferred marker is not proof of all criteria), and the real wrong-link rate.

## Decision

### 1. Scope: one class of data, existing Films only

The rule applies **only** to a **historical inferred pair**: a stored legacy pair of an original source Letterboxd code `A` (a Personal/Ratings record or archive entry already written before this record) and a TMDB movie `n` whose canonical Film already exists with a trusted `tmdb` claim. It attaches a Letterboxd claim to that **existing** Film. It never creates a Film, never admits anything, never starts an upstream call, and is not available to a new import, a live admission, Discovery or any TMDB-first input. Those keep ADR 0241 decisions 3 to 6 unchanged: a new inferred candidate settles only when its original code is verified; `proven_absent` stays disabled; a guessed title never becomes a new Film.

### 2. The rule `historical_inferred_v1`

A claim is written **only if every predicate holds**, evaluated by the planner **at write time** from stored data and never supplied by the caller (the same discipline as ADR 0184 decision 2). The stored `inferred` marker is an input to find candidates, **not** proof of any predicate:

1. the original code `A` is present in the stored source record (an item with an unknown or unproved original code stays `needs_review`);
2. the normalized stored export name equals the normalized stored **original** title of the TMDB movie `n` (an alias or localized title alone never qualifies) and the export year equals the movie's release year **exactly** (`year_drift`, `alias_title_only` and `missing_year` stay pending);
3. `n` is a **movie** (never a TV id) and is the **only** TMDB candidate by predicate 2 among stored records (one identity among all matching records, a namesake in another year being no ambiguity, as in ADR 0104 decision 1);
4. the Film owning `n` holds exactly one trusted `letterboxd` value or none; it holds **no different trusted `letterboxd` value**, and `A` is claimed by **no other Film**, no other export code claims `n`, and no stored link joins `n` to another Letterboxd id or `A` to another TMDB movie (competing LID/TMDB owners, competing export codes);
5. no ledger **veto or revocation** for `(A, n)` or either side (the old inference-only `restricts / title_year_search` row is **not** a veto for this rule, decision 4) and no **contradicting evidence** (a verified relation `A→n'` with `n'≠n`, or `n→B` with `B≠A`, in any source); and
6. the marker generation is `d1`/`open`, neither generation moves during the read, and the Film revision is unchanged at commit.

Anything else is a typed verdict (`pass`, `conflict`, `not_proved`) per ADR 0184 decision 3: only `pass` writes; a direct contradiction (predicates 4 or 5) is a `conflict` routed to the existing owner review; ambiguous or incomplete input stays **pending**, never a guess. The rule is a named, versioned, immutable artifact: a change of any predicate is `historical_inferred_v2`, not an edit.

### 3. What is written: the claim and one accepted-inference evidence row

The write reuses the existing fenced, receipted `film_external_ids` unit in `addOnly` mode (ADR 0184 decision 4): **one** `mutateFilm` batch with the marker generation, the Film revision CAS, the applied receipt, the owner-set, single-valued-scheme and unique-owner assertions of ADR 0241 decision 5, and the ADR 0184 checks (a retired TMDB id, a redirect source, an untrusted or conflicting claim of the lid or the movie) **re-asserted inside the batch**. It writes the trusted `letterboxd` claim with provenance `{source: historical_inferred, rule: historical_inferred_v1, tmdb: n, adr: 255}` **and** one identity-evidence row of the **accepted-inference shape**, in the same batch:

| Column | Value |
| --- | --- |
| `relation`, subject, object | `same_work(letterboxd_lid A, tmdb_movie n)` |
| `polarity`, `origin` | `asserts`, `live` |
| `route`, `method` | `letterboxd_export_import`, `title_year` (existing enum values; the existing `restricts` row of the same pair uses `title_year_search`) |
| `source_scope` | the literal rule id `historical_inferred_v1` (the `rule_version` column is lookup-only and is **not** used) |
| `source_root` | the SHA-256 of the **immutable historical input**: the stored legacy export record (name, year, code, record reference) and the cutoff of decision 5, in canonical form |
| `source_ref` | the reference of that stored record |

This reuses the existing columns and the existing `title_year` method, which the schema already admits; **no schema or migration is part of this record**. The one code change is that `initialSliceShape` (`src/identity-evidence.js`) must admit exactly this shape (live, `asserts`, `letterboxd_export_import`, `title_year`, scope equal to the rule id, a hex `source_root`) and nothing wider. H1 first confirms against the `0041`/`0042` triggers that no column combination is refused; a refusal is a finding returned to the owner **before** any schema is designed.

### 4. The shared accepted-pair read: a third projection, upstream eligibility untouched

ADR 0213 records an inferred export as a live `restricts` row (`title_year_search`) and the ADR 0184 reduction (`src/claim-ledger-veto.js`, `REASON_CASE`, `ELIGIBLE_EXISTS`) lets only a live `page_check` or `owner_statement` assertion lift it; `title_year` does not. Keeping every veto and writing `title_year` would therefore defeat the rule for exactly the legacy pairs it is meant for. This record adds, to the **same single reduction walk**, a third projection beside the veto and `eligible`:

- **`acceptedHistorical`** is true only when **all** hold over the live (non-withdrawn) rows of the pair: (a) exactly the accepted-inference row of decision 3 for the pinned rule version exists; (b) **every** live `restricts` row is an *inference-only restriction* (route `letterboxd_export_import`, method `title_year_search`); (c) there is **no** live `refutes` row of any kind (owner or page check), **no** owner-action row of any polarity, and **no** unresolved withdrawal chain.
- The `restricts` row is **preserved, never withdrawn, rewritten or promoted**. The class resolves an *inference-only restriction* **for acceptance**; an owner veto or revocation, a contradiction, unresolved evidence and any other kind of restriction are never consumed by it and keep their verdicts.
- `eligible` (`ELIGIBLE_EXISTS`, live `page_check` or `owner_statement`) and the veto verdict are **unchanged**. The accepted row is **never** promoted to `page_check` or `owner_statement`, never counts as `eligible`, and never contributes to positive absence. Upstream-proof eligibility stays independent.
- The shared Film-owned read `readAcceptedPairDecision` returns `{veto, eligible, acceptedHistorical}` from that one statement, and the matching in-batch guard (`claimLedgerAcceptedPairGuard`) composes the same projection, so no append between two reads can split a verdict.

**Consumers, exactly.** (1) **The Film-domain writer** (decision 3) asserts the accepted-pair guard in its batch. (2) **The Personal claim planner** (`src/personal-claim-planner.js`, which today requires both no veto and `decision.eligible`, and repeats this in its write guard) changes minimally: it requires `veto` empty **or** only the inference-only restriction under `acceptedHistorical`, and `eligible || acceptedHistorical`, in the read **and** in its guard (`claimLedgerAcceptedPairGuard` replaces `claimLedgerEligibleProofGuard` there). It is not given its own heuristic and `eligible` is not widened for anyone else. (3) **The baseline planner and the aggregate reader** attribute by the trusted claim and are not changed; a test proves that the baseline planner, the later Personal claim planner and the aggregate reader recognize the **same** accepted pair. (4) **Canonical owner lookup** reads the trusted claim and needs no change. (5) **Admission completion** (`src/film-admission-unified.js`) keeps **upstream** eligibility: live admission still obtains genuine proof, and a test proves that a Film accepted only by this class does not complete an admission. The delivery step of every consumer change is H1 (decision 8).

### 5. Immutable input and pins

The rule's input is **stored data only**: the stored legacy export record of the pair (name, year, original code) from the pinned legacy documents, the Film's stored original title and year, the Film-domain claims and the ledger. The **cutoff** is the `frozenAt` and manifest digest of the freeze that supplies them (the existing manifest contract), so the evidence `source_root` of decision 3 is reproducible. Version pin: the rule id plus a digest of the predicate source, recorded with the dry run; a changed predicate is `historical_inferred_v2`. **Unavailable facts are reported separately** and never assumed: a pair whose stored name, year or original title is absent is `not_proved: input_unavailable`, and the frozen `inferred` marker is a way to *find* candidates, not proof of the title, year or uniqueness predicates. No upstream check and no census are added; a pair failing a predicate stays pending.

### 6. Applicability to the 1,785 pairs, and what needs new checking

The count says only that the cohort exists. How many pairs pass each predicate is **unmeasured**; the bounded stored-data dry run (H2, decision 8) produces that accounting. The existing evidence (the ADR 0104 matcher and its tests, the unique-owner index, the ledger) suffices to **accept** the rule; what remains unproven is the false-match rate, which the owner declared acceptable in ADR 0104 and which per-Film correction bounds. Selective upstream verification is not a gate: it is used only for a real contradiction, through the normal live paths.

### 7. Correction: a claim is changed, not merely an evidence row withdrawn

ADR 0215 decision 5 deliberately keeps a canonical claim when evidence is revoked; a scoped withdrawal deactivates **only an evidence row**, and claim readers keep returning a trusted holder. For this provenance class the correction is therefore an **explicit, owner-gated, fenced action**, one `mutateFilm` batch, with no deletes:

1. the claim row is **demoted in place** (`trusted = 0`, kept with its provenance) so every reader stops treating it as an owner; this is the same retained-row shape the readers already refuse as an untrusted claim (ADR 0184 predicate 4);
2. an **owner-action `refutes` row** scoped to the accepted-inference row is appended in the same batch: it preserves the audit trail and acts as a veto, so predicate 5 of the rule and the accepted-pair read refuse a **reattachment** of the same pair;
3. the applied receipt and the Film revision CAS make it atomic, replay-safe and recoverable; undoing it is a separate owner assertion, not an automatic path.

**Personal repair.** Before the baseline is applied nothing is attributed through the claim, so the correction just removes the pair from the next plan. After it, the affected observations, history entries and lineage are repaired by the **existing explicit, owner-gated ADR 0246 reassignment** (only the holder `film_id` moves, content and `origin_film_id` never change, audited in the reassignment ledger); `planBaselineDelta` reports the change as `attribution_changed`, a blocker that this action resolves, never silently.

**Later independent proofs.** A later authoritative proof of the **same** pair adds upstream evidence; the claim is unchanged (`already`). A **different** pair (`A→n'`, `n'≠n`) is **not** invalidated automatically: the existing admission surfaces the owner split (`split_owners`) as a **conflict** and the correction above is applied explicitly by the owner. This record specifies no automatic invalidation.

### 8. Delivery graph (no card is created, no migration number reserved by this record)

Independent narrow substeps; none depends on S4 activation, AIR-825, S5a (AIR-826), S6 or the completion of unrelated historical cleanup. Existing S9/S10 prerequisites for the unrelated work (collisions, reverse missing LIDs, non-literal owners) and S6 (new candidates) are **unchanged**; H1 is **not** an S6 blocker.

| Step | Content | Prerequisite | Kind and boundary |
| --- | --- | --- | --- |
| H1 | planner, writer, accepted-evidence shape, shared accepted-pair read and guard, the two consumer changes of decision 4, the correction action, and the synthetic matrix | this ADR Accepted | code, dormant; rollback = revert |
| H2 (existing S9 slice, explicitly scoped as an independent substep) | bounded read-only dry run over stored data only: verdict counts per predicate and `input_unavailable` | H1 | read-only; no resolve-or-import |
| H3 (existing S10 slice, explicitly scoped as an independent substep) | apply of the `pass` cohort frozen by H2, through the existing unit, receipts and readback | H2, owner-approved plan | owner-gated write; per-claim correction of decision 7 |
| AIR-902 rebuild | depends on **H3 of the selected cohort only**, not on the whole S10 | H3 | existing AIR-902 gates unchanged |

**AIR-902 rebuild mechanism.** The baseline bundle pins its `claims` section by digest in the manifest and the freeze is two-pass; a claims snapshot cannot be spliced into the existing package. Under the current manifest contract a **new freeze, plan and package** are therefore actually necessary; the saved package is preserved and **not** re-pinned. If a baseline was already imported, `planBaselineDelta` of the new plan against it is the existing mechanism. Per ADR 0246 decision 11, pending is a legal accounted state: holding the import while the owner waits for H3 is a **temporary** hold on a material population, chosen by the owner, never a permanent import or flip gate. Acceptance authorizes no production operation.

### 9. Amend and retain

| Record | Clause | Disposition |
| --- | --- | --- |
| [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) | decision 4, *Inferred pairs* | **Amend for the historical class only**; **retain** for every new or live inferred candidate, an unknown or unproved original code, and an existing candidate Film attached to a new export code |
| ADR 0241 | decisions 3, 5, 6, 7 | **Retain**; the rule writes inside them and enables no `proven_absent` |
| ADR 0241 | slices S9, S10 | **Amend**: H2 and H3 are independent substeps of decision 8; their other scope and prerequisites are unchanged. S6 is **retained** unchanged |
| [ADR 0237](0237-d1-native-target-architecture.md) | INV-2 | **Amend the wording**: a trusted claim has two closed proof classes, authoritative upstream and accepted historical inference, distinguished by evidence method, scope and provenance; unknown is never verified and absence is never inferred. The owner's acceptance is the explicit amendment |
| [ADR 0213](0213-film-identity-evidence-ledger.md) | decision 3 and decision 4 (`restricts` blocks proof; `title_year_search` never proof; `initialSliceShape`) | **Amend**: one accepted-inference `asserts` shape (decision 3 above) and the projection `acceptedHistorical` (decision 4). `title_year_search` is still never proof and the `restricts` row is preserved |
| [ADR 0215](0215-identity-evidence-full-model.md) | decision 5 (a claim survives an evidence revoke) | **Amend for this class**: the correction of decision 7 changes the claim and appends the veto row in one batch. **Retain** the Discovery E2c behaviour |
| [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) | the amended reduction ("`title_year` does not lift a restriction") | **Amend**: it still does not lift it for `eligible`; only `acceptedHistorical` resolves an inference-only restriction. **Retain** the planner proof, retired-id, redirect, untrusted or conflicting claim checks, write-time fence and readback |
| [ADR 0104](0104-inferred-letterboxd-identity.md) | decision 1 criteria | **Reused** as predicates 2 to 4; its trusted-claim effect is restored only by this rule for the historical class; its pre-canonical link effect stays retired |
| [ADR 0105](0105-live-catalog-input-and-tmdb-search-admission.md) | TMDB search and inferred admission | **Retain** the retirement; nothing is admitted |
| [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) | decision 11 (pending is legal), reassignment, baseline conversion | **Retain**; only the two Personal consumer changes of decision 4 are added |

## Synthetic case matrix (to be implemented as fixtures of H1; none has been run)

| Case | Expected verdict |
| --- | --- |
| unique exact original title and year, `n` a movie, no competitor | `pass`: claim written, provenance `historical_inferred_v1`, evidence row written, readback confirms |
| same title and year on two movies | `not_proved` (ambiguous), pending |
| year off by one, or alias or localized title only | `not_proved`, pending |
| two export codes claim the same `n`, or `A` appears with two TMDB movies | `conflict`, owner review, nothing written |
| `n` already holds a different trusted `letterboxd` value, or the value is owned by another Film | `conflict`, nothing written |
| stale, revoked or contradicting evidence for the pair | `conflict` or `not_proved` per decisions 2 and 4; nothing written |
| TV id | `not_proved` |
| two attachers race for the same `n` or the same `A` | exactly one wins at the fenced batch and the unique owner index; the other re-reads and becomes `conflict` or `already` |
| replay of the same plan | `already`: no write, no receipt, no revision |
| later authoritative proof `A→n'` with `n'=n` | evidence added, claim unchanged |
| later authoritative proof `A→n'` with `n'≠n` | `conflict` (`split_owners`), **no automatic invalidation**; owner-gated correction of decision 7 |
| legacy pair carrying only the old `restricts / title_year_search` row | `acceptedHistorical` true after the write; the `restricts` row preserved; `eligible` stays false; admission completion still not satisfied |
| the same pair with an owner veto, a `page_check` refutation, an unresolved chain or a non-inference `restricts` | `acceptedHistorical` false; verdict unchanged; nothing written |
| the three readers (baseline planner, later Personal claim planner, aggregate reader) on one accepted pair | all recognize it; with the claim demoted, all refuse it |
| withdrawal of the accepted evidence row only | claim still trusted (ADR 0215 decision 5), proving that correction must change the claim |
| correction (claim demoted + owner `refutes` row, one batch), then replay | applied once, replay is `already`; reattachment of the same pair refused by the veto; rows retained |
| lossless reassignment after a baseline import | holder `film_id` moves through the ADR 0246 reassignment; content and `origin_film_id` unchanged; `planBaselineDelta` no longer reports `attribution_changed` |
| any new or live inferred candidate | still candidate-only (ADR 0241 decision 4); no claim, no evidence row |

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

This record is documentation only; reverting it is an ordinary reviewed documentation revert. It authorizes **no** production read or write, freeze or read export, upstream request, resolve-or-import, flag, Scheduled Task, Access change, migration, backfill, apply or cutover. Code of H1 is reversible by revert; claims written by a later owner-gated apply are not reverted by code rollback and are corrected per claim by the action of decision 7 (the claim is demoted and a veto row appended, nothing deleted). The AIR-902 import and AIR-910 S6/S9/S10 follow their own gates; AIR-901 is independent.

## Evidence

- **Original decision:** the owner's instruction of 2026-12-12 on [AIR-929](https://trello.com/c/3k867meK) (a revisit with direction, not a decision on this text); the 2026-11-08 [AIR-388](https://trello.com/c/fFvwYLjM#comment-6af092e25b9e2259c53d3e52) decision quoted by ADR 0104.
- **Implementation:** none yet.
- **Dated verification:** offline reading of ADR 0104, 0105, 0184, 0213, 0215, 0241, 0246, the export contract, the Personal baseline runbook and `main` `3683536`; RCA counts as quoted on the card (aggregated). No production readback, no frozen-bundle read, no upstream call, no test run for the planned fixtures.
- **Uncertainty:** the pass rate of each predicate over the cohort; the true false-match rate; whether the existing `0041`/`0042` triggers admit the accepted-inference row shape without a schema change (H1 confirms; a refusal returns to the owner); whether any applied Personal row already exists (the card states the import has not run, not re-verified live here).

## Follow-ups

On acceptance, register H1, the S9/S10 extension and the AIR-902 rebuild on their existing cards through the ordinary process; the Product Owner's ADR-specific disposition (Accepted or Rejected, with date and approval link) must be recorded here and in the [registry](README.md) before merge.
