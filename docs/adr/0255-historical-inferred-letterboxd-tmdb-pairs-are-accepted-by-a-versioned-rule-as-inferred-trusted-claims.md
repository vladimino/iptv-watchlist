# ADR 0255: A historical inferred Letterboxd↔TMDB pair is accepted as a trusted claim by one versioned rule, recorded as accepted inference and never as upstream proof

**Status:** Accepted  
**Amended by ADR 0295:** [ADR 0295](0295-retire-the-separate-letterboxd-claim-producer.md) (Accepted 2026-12-24; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2179#issuecomment-8041110989)): consumer (2) of the accepted-pair rule, the Personal claim planner, is removed; the rule itself is unchanged.  
**Amendment 1:** Accepted 2026-12-24 (AIR-1039; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2193#issuecomment-8043871426)); see [Amendment 1](#amendment-1-accepted-air-1039-the-writer-and-the-owner-correction-have-no-tool)  
**Amended by ADR 0300:** [ADR 0300](0300-owner-checks-one-film-against-letterboxd-and-moves-its-marks.md) (Accepted 2026-12-25): the owner can check one Film and move a wrong code with its marks; point 3 of Amendment 1 is replaced.  
**Original decision date:** 2026-12-12 (Product Owner, option A)  
**Recorded at:** 2026-12-12, from `main` `3683536` (code and documents read at that head; no production readback, no upstream call)  
**Approval source:** [Product Owner decision, option A, Accepted, 12 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1459#issuecomment-7649975551), recorded by the Delivery Controller after the independent architecture review (technical PASS on head `c60ecb1`). It is a design decision, **not** a production GO: H3 and the AIR-902 import keep their separate operation gates  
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

0. **Fixed cohort.** The pair is an entry of the pinned historical cohort: a stored `inferredPairs` entry (or the record `identity` mark) `{basis: original_title_exact_year_unique, sourceRef: <export sha256>, letterboxd: A, tmdb: n}` present in the **pinned freeze** whose manifest digest the dry run records. A pair created after that freeze, or any live inference, is never in the cohort and stays a candidate (ADR 0241 decision 4);
1. the original code `A` is present in the stored source record (an item with an unknown or unproved original code stays `needs_review`);
2. **title, year and uniqueness (the ADR 0104 matcher predicates), by one of two named bases, reported per pair:** `recomputed` when the retained original export name and year and the Film's stored original title and year are all available and the normalized name equals the original title and the year is exact; otherwise `persisted_basis`, where the persisted matcher provenance (`basis: original_title_exact_year_unique` with its export `sourceRef`, written by the import only when the matcher had proved these predicates at the import cutoff) stands for them. Neither basis re-checks upstream (see decision 5 and the owner choice);
3. `n` is a **movie** (never a TV id) and its Film exists with exactly one trusted `tmdb` claim for `n`; under `recomputed` it is also the only candidate by predicate 2;
4. the Film owning `n` holds exactly one trusted `letterboxd` value or none; it holds **no different trusted `letterboxd` value**, and `A` is claimed by **no other Film**, no other export code claims `n`, and no stored link joins `n` to another Letterboxd id or `A` to another TMDB movie (competing LID/TMDB owners, competing export codes);
5. no ledger **veto or revocation** for `(A, n)` or either side (the old inference-only `restricts / title_year_search` row is **not** a veto for this rule, decision 4) and no **contradicting evidence** (a verified relation `A→n'` with `n'≠n`, or `n→B` with `B≠A`, in any source); and the **exact pair `(A, n)` has no retired accepted-inference row** (decision 7); and
6. the marker generation is `d1`/`open`, neither generation moves during the read, and the Film revision is unchanged at commit.

Anything else is a typed verdict (`pass`, `conflict`, `not_proved`) per ADR 0184 decision 3: only `pass` writes; a direct contradiction (predicates 4 or 5) is a `conflict` routed to the existing owner review; ambiguous or incomplete input stays **pending**, never a guess. The rule is a named, versioned, immutable artifact: a change of any predicate is `historical_inferred_v2`, not an edit.

### 3. What is written: the claim and one accepted-inference evidence row

The write reuses the existing fenced, receipted `film_external_ids` unit in `addOnly` mode (ADR 0184 decision 4): **one** `mutateFilm` batch with the marker generation, the Film revision CAS, the applied receipt, the owner-set, single-valued-scheme and unique-owner assertions of ADR 0241 decision 5, and the ADR 0184 checks (a retired TMDB id, a redirect source, an untrusted or conflicting claim of the lid or the movie) **re-asserted inside the batch**: the *negative* and current-identity predicates (no veto other than the inference-only restriction, no competing owner, the source record digest equals `source_root`, the TMDB claim and Film revision are current) are asserted **before** the inserts, and the *positive* fact that the new evidence row now makes `acceptedHistorical` true is asserted by a **final statement after** the inserts, so no precondition requires evidence that does not yet exist. It writes the trusted `letterboxd` claim with provenance `{source: historical_inferred, rule: historical_inferred_v1, tmdb: n, adr: 255}` **and** one identity-evidence row of the **accepted-inference shape**, in the same batch:

| Column | Value |
| --- | --- |
| `relation`, subject, object | `same_work(letterboxd_lid A, tmdb_movie n)` |
| `polarity`, `origin` | `asserts`, `live` |
| `route`, `method` | `letterboxd_export_import`, `title_year` (existing enum values; the existing `restricts` row of the same pair uses `title_year_search`) |
| `source_scope` | the literal rule id `historical_inferred_v1` (the `rule_version` column is lookup-only and is **not** used) |
| `source_root` | the SHA-256 of the **basis-specific canonical payload**: for `persisted_basis`, the persisted exact pair, `kind`, `basis`, export `sourceRef` (SHA-256), the record reference, the **original** pre-ADR freeze and cohort digest and the rule pin; for `recomputed`, the same plus the raw export name and year and the Film's stored original title and year. The selected basis is recorded in the provenance and in `source_ref` |
| `source_ref` | the reference of that stored record |

This reuses the existing columns and the existing `title_year` method, which the schema already admits; **no schema or migration is part of this record**. The one code change is that `initialSliceShape` (`src/identity-evidence.js`) must admit exactly this shape (live, `asserts`, `letterboxd_export_import`, `title_year`, scope equal to the rule id, a hex `source_root`) and nothing wider. H1 first confirms against the `0041`/`0042` triggers that no column combination is refused; a refusal is a finding returned to the owner **before** any schema is designed.

### 4. The shared accepted-pair read: a third projection, upstream eligibility untouched

ADR 0213 records an inferred export as a live `restricts` row (`title_year_search`) and the ADR 0184 reduction (`src/claim-ledger-veto.js`, `REASON_CASE`, `ELIGIBLE_EXISTS`) lets only a live `page_check` or `owner_statement` assertion lift it; `title_year` does not. Keeping every veto and writing `title_year` would therefore defeat the rule for exactly the legacy pairs it is meant for. This record adds, to the **same single reduction walk**, a third projection beside the veto and `eligible`:

- **`acceptedHistorical`** is true only when **all** hold over the live (non-withdrawn) rows of the pair: (a) exactly the accepted-inference row of decision 3 for the pinned rule version exists; (b) **every** live `restricts` row is an *inference-only restriction* (route `letterboxd_export_import`, method `title_year_search`); (c) there is **no** live `refutes` row of any kind (owner or page check), **no** owner-action row of any polarity, and **no** unresolved withdrawal chain.
- The `restricts` row is **preserved, never withdrawn, rewritten or promoted**. The class resolves an *inference-only restriction* **for acceptance**; an owner veto or revocation, a contradiction, unresolved evidence and any other kind of restriction are never consumed by it and keep their verdicts.
- `eligible` (`ELIGIBLE_EXISTS`, live `page_check` or `owner_statement`) and the veto verdict are **unchanged**. The accepted row is **never** promoted to `page_check` or `owner_statement`, never counts as `eligible`, and never contributes to positive absence. Upstream-proof eligibility stays independent.
- **Two uses of the one reduction.** For **Personal** the combined **positive** guard below applies. For the **pair-veto aggregate and Availability** path only the old inference-only restriction is suppressed when `acceptedHistorical` holds; today's no-veto and no-eligible result for an ordinary pair is preserved and **positive proof is not required globally**. **The one combined acceptance expression for identity use** (never for admission completion): `identityAccepted = (eligible AND no veto) OR (acceptedHistorical AND no disallowed veto)`, where a *disallowed* veto is any verdict other than the preserved inference-only `identity_evidence_restricted`. It is the existing `REASON_CASE` with that single suppression, selected by a mode parameter of the existing pure reduction (`classifyClaimLedger`) and the SQL reduction, so the pure and SQL forms cannot diverge. For a pair without the accepted row it is byte-identical to today's behaviour.
- The shared Film-owned read `readAcceptedPairDecision` returns `{veto, eligible, acceptedHistorical, identityAccepted}` from that one statement, and one guard, `claimLedgerAcceptedPairGuard`, composes the same expression, so no append between two reads can split a verdict. The coherent snapshot of the ledger column carries the extra columns the projection needs (`route`, `method`, `source_scope`, `source_root`, polarity, origin, withdrawals) beside the existing ones; the existing capture revalidation is kept.

**Consumers, exactly (identity use).** (1) **The Film-domain writer** (decision 3). (2) **The Personal claim planner** (`src/personal-claim-planner.js`): today it requires `decision.veto` empty **and** `decision.eligible` in the read, and ANDs a separate eligible-proof guard and a veto guard in the write guard. Both the read and the guard are replaced by the one `identityAccepted` expression and its single guard, so the veto guard cannot refuse what the read accepted. (3) **The aggregate resolver in pair-veto mode** (`src/film-aggregate-resolver.js`, `classifyClaimLedger` per settled pair), which refuses a Film on the preserved `identity_evidence_restricted` and so would make a previously usable TMDB Film unavailable once the claim exists, **and its pair-veto users**, `src/availability-reader.js` and `src/availability-binding.js`: they call the same shared reduction in identity mode over the snapshot of (2). There is no second resolver and no blanket bypass; the default aggregate mode and every non-historical pair behave as before. (4) **The baseline planner and the aggregate reader** attribute by the trusted claim and need no change of their own. (5) **Canonical owner lookup** reads the trusted claim and needs no change. (6) **Admission completion** (`src/film-admission-unified.js`) keeps upstream `eligible`: a live admission still needs genuine proof, and a Film accepted only by this class does not complete one. Tests exercise the **actual pair-veto reader and binder path** and **both guards**, not only the default aggregate mode, plus the unchanged non-historical case. The delivery step of every consumer change is H1 (decision 8).

### 5. Immutable input, pins, and what is actually retained

The cohort and the cutoff are the **pinned freeze** (`frozenAt` and manifest digest of the existing contract) and its recorded cohort digest, so the evidence `source_root` is reproducible and a newly created live pair never enters it. Version pin: the rule id plus a digest of the predicate source (a changed predicate is `historical_inferred_v2`).

**What is retained, from the contract.** The record `identity` mark and each `inferredPairs` entry persist `{kind, basis: original_title_exact_year_unique, sourceRef: <export sha256>}` and, for the entry, the pair `{letterboxd, tmdb}` ([record contract](../reference/integrations/letterboxd-user-facts.md), `src/letterboxd-facts.js`). They do **not** persist the original export name and year, and the baseline bundle does not promise the export archive or full catalog title and year. If H2 ran with `recomputed` as the only basis, the result could be 1,785 `input_unavailable` and the import would stay blocked after implementation. **Not verified here:** the actual retained fields and their coverage in the private frozen inputs and the source archives. They are reachable only through the AIR-902 executor's private context, and this record makes no read of them and no new freeze, network request or census. The pre-disposition step is for that executor to report **aggregate** coverage (counts per available field, no identifiers).

**Basis rules that hold under any selected basis:** `persisted_basis` never requires a missing raw name or year; the rule **never falls back** to `persisted_basis` when raw inputs are available and **contradict** the match (that pair is `conflict`); the cohort is the **original pre-ADR freeze**, never a rolling or newer one. The persisted mark records that the approved inferred plan wrote the method; the import writer did not itself rerun the matcher, so `persisted_basis` is **accepted historical provenance, not proof independently verified at apply**. Under choice A no new freeze, raw export reconstruction or upstream call is a prerequisite; the AIR-902 executor reports aggregate availability and mark-integrity counts from existing files only.

**The narrowest alternative, selected by the owner (option A, see the decision above):** where raw name and year are not retained, the persisted matcher provenance for the exact pair, plus the **current** Film-domain checks (predicates 1 and 3 to 6: current ownership, competing owners and export codes, contradiction, veto and retirement), is the basis (`persisted_basis`). It is not an upstream re-verification gate. Unavailable facts are reported separately per basis and never assumed.

### 6. Applicability to the 1,785 pairs, and what needs new checking

The count says only that the cohort exists. How many pairs pass each predicate is **unmeasured**; the bounded stored-data dry run (H2, decision 8) produces that accounting. The existing evidence (the ADR 0104 matcher and its tests, the unique-owner index, the ledger) suffices to **accept** the rule; what remains unproven is the false-match rate, which the owner declared acceptable in ADR 0104 and which per-Film correction bounds. Selective upstream verification is not a gate: it is used only for a real contradiction, through the normal live paths.

### 7. Correction: the claim is removed, the evidence is retained

ADR 0215 decision 5 keeps a canonical claim when evidence is revoked, and a claim left in the table as `trusted = 0` would poison ownership: `film-admission-unified` treats any untrusted row of a value as blocked even beside a new trusted owner, and the aggregate resolver refuses a Film that owns an unsettled claim. Demoting in place is therefore **not** the correction. For this provenance class the correction is an **explicit, owner-gated, fenced** action, one `mutateFilm` batch, with no deletion of history:

0. the action **pins the exact current claim and its historical provenance** (`historical_inferred_v1`, the pair, the evidence key). If an **independent authoritative proof of the same pair** (a live `page_check` or `owner_statement`) now supports the claim, revoking the inference does **not** remove or revoke that independently verified claim: only the accepted-inference row is withdrawn;
1. otherwise the claim is **removed** by the existing `film_external_ids` removal (the non-`addOnly` form over the `letterboxd` scheme of that Film, which by predicate 4 holds only this claim), under the marker generation, the Film revision CAS and the applied receipt, which keeps the removal's provenance; H1 confirms the receipt is durable, and a gap is a finding, not a new subsystem;
2. a **scoped refutation** names the accepted-inference evidence row and withdraws exactly that row (it is not a proposition-level veto); the accepted row, the `restricts` row and every independent verified row are **retained**;
3. **reattachment of the exact retired pair** is prevented by predicate 5 (the pair has a withdrawn accepted-inference row), which is keyed by `(A, n)` only. A genuine authoritative correction to **another Film** (`A→n'`) is unaffected: `A` no longer has a claim, so the normal admission attaches it, and both Films stay usable by TMDB.

**Personal repair.** Before the baseline is applied nothing is attributed through the claim, so the correction only removes the pair from the next plan. After it, the affected observations, history entries and lineage are repaired by the existing explicit, owner-gated ADR 0246 reassignment (only the holder `film_id` moves, content and `origin_film_id` never change, audited in the reassignment ledger); `planBaselineDelta` reports `attribution_changed`, a blocker that this action resolves, never silently.

**Later independent proofs.** A later authoritative proof of the **same** pair adds upstream evidence and leaves the claim (`already`). A **different** pair is **not** invalidated automatically: the existing admission surfaces `split_owners` as a **conflict** and the owner applies the correction above.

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
| [ADR 0215](0215-identity-evidence-full-model.md) | decision 5 (a claim survives an evidence revoke) | **Amend for this class**: the correction of decision 7 removes the claim and withdraws the accepted row in one batch. **Retain** the Discovery E2c behaviour |
| [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) | the amended reduction ("`title_year` does not lift a restriction") | **Amend**: it still does not lift it for `eligible`; only `acceptedHistorical` resolves an inference-only restriction. **Retain** the planner proof, retired-id, redirect, untrusted or conflicting claim checks, write-time fence and readback; the pair-veto reader and binder path gains identity mode (decision 4) |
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
| the three readers (baseline planner, later Personal claim planner, aggregate reader) on one accepted pair | all recognize it; with the claim removed, none does |
| withdrawal of the accepted evidence row only | claim still trusted (ADR 0215 decision 5), proving that correction must remove the claim |
| correction (claim removed + scoped refutation of the accepted row, one batch), then replay | applied once, replay is `already`; reattachment of the same pair `(A, n)` refused by predicate 5; all evidence rows retained |
| wrong `A→n`, correction, then `A→n'` attached | `A→n'` attaches through normal admission; both Films still resolve by TMDB (no untrusted row remains); Personal history retained |
| claim present: aggregate resolver in pair-veto mode, availability reader and binder, both Personal guards | the previously usable TMDB Film stays usable; with a non-historical `restricts` pair the verdict is unchanged |
| pair created after the pinned freeze | not in the cohort; candidate only |
| `persisted_basis` pair vs `recomputed` pair | reported separately; both subject to predicates 0, 1 and 3 to 6 |
| lossless reassignment after a baseline import | holder `film_id` moves through the ADR 0246 reassignment; content and `origin_film_id` unchanged; `planBaselineDelta` no longer reports `attribution_changed` |
| any new or live inferred candidate | still candidate-only (ADR 0241 decision 4); no claim, no evidence row |

## Owner decision in this record

**Selected: option A** ([approval](https://github.com/vladimino/iptv-watchlist/pull/1459#issuecomment-7649975551)). `recomputed` when the retained raw inputs are available and consistent, otherwise `persisted_basis` for the fixed original pre-ADR historical cohort, with the exact persisted matching provenance and the **current** ownership, competition, contradiction, veto and retirement checks. No fallback when raw inputs contradict the match, no upstream verification prerequisite, no new Films, no widening of live admission or positive absence. The raw-input coverage and the pass rate stay **unmeasured**, and the offline aggregate report requested from the AIR-902 executor is **not** an additional implementation gate. Options B (`recomputed` only) and C (ADR 0241 per-code upstream verification as the only path) were not selected.

## Alternatives considered

- **A. Keep per-LID upstream verification (ADR 0241 as accepted):** rejected as the **only** path. It needs the blocked page or an authorized resolve-or-import side effect and leaves 90.4% of the cohort unattributed with no owner-visible cost bound. It remains the rule for all new inferred candidates and the arbiter of any contradiction.
- **B. This record: a narrow, versioned, predicate-bound historical rule** (recommended). Same owner lookup, no new authority, explicit provenance, per-Film correction.
- **C. Trust the stored `inferred` marker as a whole:** rejected. The marker does not prove that the year, original-title, uniqueness and absence-of-competitor predicates still hold today, and ADR 0241 correctly refused to treat it as proof.
- **D. Verify a sample or a risk-based subset by upstream and accept the rest:** rejected as a gate. It requires upstream capacity that does not exist, would introduce an arbitrary threshold and does not change what the rule can know.
- **E. Let Personal attribute by its own title/year heuristic:** rejected; it would create a second identity authority and bypass the planner.

The proof basis was the one material choice, decided above (option A).

## Consequences

Advantages: the previously imported data regains practical value (up to the number of pairs that pass every predicate) with one existing writer and no schema; a contradiction is surfaced, never overwritten; correction loses nothing. Costs and risks: a small accepted chance of a wrong link (same original title and year, a type or year mislabel, a collision outside the old candidate set, a link or veto changed after the stored marker); visible through provenance, bounded by the predicates, and correctable per Film. The RCA does not measure a false-match rate and this record does not claim one. The class distinction adds a rule that every future reader of "trusted" must respect: strength is read from the evidence, never assumed.

## Recovery and migration boundary

This record is documentation only; reverting it is an ordinary reviewed documentation revert. It authorizes **no** production read or write, freeze or read export, upstream request, resolve-or-import, flag, Scheduled Task, Access change, migration, backfill, apply or cutover. Code of H1 is reversible by revert; claims written by a later owner-gated apply are not reverted by code rollback and are corrected per claim by the action of decision 7 (the claim is removed and the accepted evidence row withdrawn by a scoped refutation, history retained). The AIR-902 import and AIR-910 S6/S9/S10 follow their own gates; AIR-901 is independent.

## Evidence

- **Original decision:** the owner's disposition linked above; the owner's instruction of 2026-12-12 on [AIR-929](https://trello.com/c/3k867meK) (a revisit with direction, not a decision on this text); the 2026-11-08 [AIR-388](https://trello.com/c/fFvwYLjM#comment-6af092e25b9e2259c53d3e52) decision quoted by ADR 0104.
- **Implementation:** none yet.
- **Dated verification:** offline reading of ADR 0104, 0105, 0184, 0213, 0215, 0241, 0246, the export contract, the Personal baseline runbook and `main` `3683536`; RCA counts as quoted on the card (aggregated). No production readback, no frozen-bundle read, no upstream call, no test run for the planned fixtures.
- **Uncertainty:** the raw name and year coverage of the saved inputs (not read here); the pass rate of each predicate over the cohort; the true false-match rate; whether the existing `0041`/`0042` triggers admit the accepted-inference row shape without a schema change (H1 confirms; a refusal returns to the owner); whether any applied Personal row already exists (the card states the import has not run, not re-verified live here).

## Follow-ups

On acceptance, register H1, the S9/S10 extension and the AIR-902 rebuild on their existing cards through the ordinary process; the Product Owner's ADR-specific disposition (Accepted or Rejected, with date and approval link) must be recorded here and in the [registry](README.md) before merge.

## Amendment 1 (Accepted, AIR-1039): the writer and the owner correction have no tool

**Status:** Accepted 2026-12-24 (option: as written; no replacement correction tool). **Approval source:** [Product Owner decision, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2193#issuecomment-8043871426).

**Problem.** [PR #2110](https://github.com/vladimino/iptv-watchlist/pull/2110) (AIR-1039, commit `0e929ed5`) deleted the whole tooling of `historical_inferred_v1`: planner, writer, runner and the correction of decision 7 (see the [retired runbook](../runbooks/historical-inferred-claims.md)). This record still describes them as available. The claims are live: the [H3 apply of 2026-12-15](../evidence/d1-migration/air-930-h3-apply-2026-12-15.md) wrote and verified 1,785 pairs.

**Decision.** Accept that the rule is closed to writing and that a wrong accepted pair has no correction path. Build no replacement now.

1. **No tool, no longer in force as operations:** the planner and write of decisions 2 and 3 (no further pair can be accepted); the H1 to H3 delivery steps and the AIR-902 rebuild mechanism of decision 8 as something to run again; decision 7 points 0 to 2 (pin, claim removal, scoped withdrawal of the accepted row). Decision 9's amendment of ADR 0215 decision 5 therefore has no executor: the claim survives.
2. **Still in force:** the read projection of decision 4 (`acceptedHistorical`, `identityAccepted`), including its reading of any stored withdrawal; every identity veto and the ADR 0184/AIR-624 reduction; the limits of decisions 1 and 5 (historical class only, never a new or live inference, never upstream proof); the refusals of ADR 0241. Claims, evidence rows, receipts, provenance and Personal facts stay. Consumer (2) was already removed by [ADR 0295](0295-retire-the-separate-letterboxd-claim-producer.md).
3. **A wrong pair found today** (replaced by [ADR 0300](0300-owner-checks-one-film-against-letterboxd-and-moves-its-marks.md): the owner's check on the Film card). Until ADR 0300: no route, operator or script removes or moves the claim, or writes a veto for a `letterboxd_lid` to `tmdb_movie` pair. Record it as a confirmed defect, with the Film, the pair and the evidence, and take a new owner-approved change (a narrow tool or an operation plan). Do not edit the rows by hand under this record. The deleted code in git history is a starting point, not a runnable path.

**What does not substitute for the correction** (read on `main` at `a9e65467`):

- unified admission of the right pair `A→n'` does not move the claim: with `A` owned by the Film of `n`, it ends as a conflict (such as `split_owners`) and writes nothing. Decision 7 point 3 and the matrix row "wrong `A→n`, correction, then `A→n'`" therefore cannot happen;
- `lid_tmdb_attach` (`/api/admin/letterboxd/lid-recheck`, [ADR 0217](0217-source-independent-film-admission.md)) adds TMDB to a lid-only Film; it removes nothing;
- the Admin identity actions of Discovery judge Discovery observations, not this pair;
- `mergeFilms` (`src/canonical-mutations.js`) and the Personal reassignment (`src/personal-reassignment.js`, ADR 0246) have no caller in `src/`; and merging two different films would be wrong. So the **Personal repair** of decision 7 has no operator path either.

**Consequences.** Until such a change, a wrong pair keeps the code on the wrong Film: identity reads treat it as accepted, facts that arrive by that code are attributed to that Film, and the right Film cannot receive the code. Its TMDB identity is unaffected. The false-match rate remains unmeasured. The per-Film correction was the bound on the accepted risk of option A; this amendment removes that bound.

**Alternatives.** Restore a narrow correction tool now: keeps the bound, costs code and tests for a case not yet observed. Re-verify or retract the cohort: not proposed; it needs the upstream proof this record found unavailable, or deletes working attribution.

**Boundary.** Documentation only: no code, data, migration, flag or production operation.
