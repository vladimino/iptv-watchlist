# ADR 0229: Ordinary prediction work for a Film uses the one proven existing storage key; every multi-holder or unproven state is deferred with explicit diagnostics

**Status:** Proposed  
**Original decision date:** Not decided. Concept direction A selected by the Product Owner 2026-11-29 ([direction](https://github.com/vladimino/iptv-watchlist/pull/1130#issuecomment-7259592689)); this record is not an acceptance.  
**Recorded at:** 2026-11-29  
**Approval source:** not documented (final owner disposition pending; see the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate))  
**Related work:** [AIR-712](https://trello.com/c/pL31RhTn), [PR #1130](https://github.com/vladimino/iptv-watchlist/pull/1130) (suppression-only rule, on HOLD), [Concept Brief](https://trello.com/c/pL31RhTn#comment-6b0c5c25b8d098f871e64959); done prerequisites on the card: [AIR-647](https://trello.com/c/WKSwJOwm), [AIR-648](https://trello.com/c/zh0cfDWK); diagnostics [AIR-657](https://trello.com/c/PGdhP4Ci)  
**Supersedes:** None  
**Amends (only if accepted):** [ADR 0201](0201-recovery-admits-stored-letterboxd-id-via-catalog-film.md) is extended from owner recovery cohorts to ordinary work (no text of 0201 changes meaning for recovery); [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) is **applied unchanged** (G1 and decision 6b are not weakened). The eventual implementation owes updates to [prediction-runner](../reference/api/prediction-runner.md), the MCP reference, [prediction operations](../runbooks/prediction-operations.md) and, if the flow changes, the [prediction pipeline diagram](../architecture/prediction-pipeline.md); none are changed by this design-only record.  
**Superseded by:** None

## Context

One canonical Film can hold prediction facts under either typed spelling of its identity: a Letterboxd id or `tmdb_<n>`. The queue rebuild keys a Film by the spelling the catalog or Watchlist gives it. When the stored facts lie under the other spelling, the ordinary rule sees "no prediction", queues the Film, and a submit writes a **second** pointer and lineage under the queue spelling (lead: Outbreak, LID `21io` / `tmdb_6950`; live impact not proven, see the [census plan](../evidence/prediction/air-712-census-plan-2026-11-29.md)). ADR 0201 already keeps the stored id for owner recovery cohorts. PR #1130 only suppresses work when the alias prediction is current. The [AIR-627 audit](https://trello.com/c/IOERZ9GI#comment-6b06a0deb3fbeaeb5f93f8b2) cited in ADR 0216 found 15 pointer keys reachable only through the ratings link, eleven of them with a second pointer (five with a different current value): multi-holder Films exist.

How the existing code commits a pointer (`src/prediction-d1.js` `savePredictions`): one D1 batch containing a compare-and-swap of the **global** `prediction_domain_authority.generation` (every prediction-domain write moves it), the `prediction_domain_cas` check, the runner commit guard (lease name, run id, epoch, submit-gate token, expiry), the delete and insert of that key's pointer and lineage, and optional extra statements supplied through the commit-extra hook (as the staged-row deletion already does, and as [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) does with a single-use witness for the identity writers).

## Decision (proposed)

### A. Work key

1. **One canonical work identity per proven Film.** The work item (queue membership, `requiredWork`, selection, manifest, guarded submit, retry, recovery) is keyed by one **work key** chosen by a deterministic rule over the Film's authorized alias set (ADR 0216 6b):
   - **Exactly one holder spelling** (see the holder taxonomy below): the work key is that spelling, whatever spelling the catalog uses.
   - **No holder under any spelling:** the work key is the **spelling the queue already admits today** (the deterministic `allEnrichmentFilms` / Watchlist-catalog representative, including its multiple-lid and TV/retired-key behaviour, unchanged); the other authorized spelling is not queued. The implementation proves parity of that representative against `main` before and after on the fixtures (multiple Letterboxd ids, a retired key versus its survivor). First writes therefore create one lineage under one key.
   - **More than one holder spelling or any unproven state:** deferred (section C).
2. **Both spellings preserved.** No key, pointer, fingerprint, lineage or immutable body is renamed, copied, merged or deleted; there is no migration to a canonical key (a separate L3 decision if ever wanted). Reads and diagnostics report every authorized spelling and which one is the work key.

### B. Holder taxonomy (a queue entry is never a holder)

A spelling is classified from its own stored facts, never from queue membership:

| Class | Meaning | Work-key effect |
| --- | --- | --- |
| prediction holder | a readable `prediction_pointer` row with a verified body | holder |
| fingerprint-only | `prediction_fingerprint` row, no pointer | holder: it becomes the work key. Reuse is **conditional on the actual compatibility and denial verdict** (`fingerprintUsable`): `prediction_only` when usable, `fingerprint_and_prediction` on the same key otherwise; never regenerated under another key |
| lineage-only | `prediction_lineage` rows, no pointer | holder: a pointer was replaced or removed; the key continues that lineage |
| pointer with unreadable body | pointer row whose R2 body is missing or unverifiable | **unproven** (deferred): never "current", never "absent" |
| retry-only | only a queue `retries` record | **not a holder** (as `predictionDiagnosticStorage` treats it), but it is never bypassed: while a retry record on **any authorized spelling** of the Film is exhausted, in backoff or held, the Film is deferred (`retry_pending_other_spelling`) and neither selected nor reset, nor selected twice; when the budget lapses it is eligible on the work key through the normal rebuild. A retry record on the work key keeps its meaning unchanged |
| active recovery intent | ADR 0201 stored id | **precedence:** an explicit owner recovery intent applies only while its stored id is the Film's single proven holder; when the Film is multi-holder or unproven the intent stays pending with a typed reason (`recovery_deferred_multi_holder` / `_unproven`) and is neither applied to an arbitrary spelling nor silently downgraded. Denial of the actual stored version is preserved, and a fingerprint denial is never downgraded to prediction-only |
| split facts | fingerprint under one spelling, pointer under the other (or lineage on another) | more than one holder spelling: deferred |
| none | all spellings proven empty | no holder (A1) |

### C. Deferral: every multi-holder or unproven state

3. **Default policy of this ADR: defer every multi-holder state, without choosing a write key.** Updating only one of two identical pointers would make them diverge, so even provably equivalent holders are not written. Diagnostics distinguish **equivalent** (same immutable body hash and lineage ancestry; same score alone is not equivalence, and equal prediction content still does not prove equal fingerprint, retry or recovery state, so equivalence is reported but never acted on), **divergent**, and **not comparable/unknown**. Any automatic consolidation or authority rule is deferred until census evidence and a **separate** owner decision; this ADR does not invent a merge algorithm or a winner.
4. **Deferral semantics.** A deferred Film: is visible (typed reason in `prediction_diagnostics`, the queue read model and the manifest refusal list); is not queued as ordinary work on any spelling; does not consume an automatic retry, a model call or a manifest slot; is never counted as current or as "no pending work" (diagnostics report `deferred`, distinct from `none`/`current`); and becomes eligible again through the **normal rebuild** when its cause is resolved (a single holder, completed proof, coverage complete). There is no manual clearing and no new global producer pause.
5. **Unproven identity is not absence.** `partial`, `unavailable`, moved, held, conflicting or retired-key evidence never permits a first write that could start a second lineage and never reads as "no holder" (the evidence states and the narrower write policy for a Film with no link evidence are in decision 6). A **retired/TV key** (retire decision on the movie id, no restore) defers the Film, while a **valid surviving Film whose retired claim ADR 0216 already removes before conflict evaluation** is evaluated on the survivor's remaining claims and is eligible.

### D. Eligibility impact and G1 coverage

6. **G1 read attribution is unchanged; the prediction WRITE policy is stated separately.** ADR 0216 6b stands: ratings-link coverage is `complete` only with a non-empty seed set whose every seed is present, and **one authorized spelling does not prove that no other key holds facts** (the AIR-627 audit found 15 historical pointer keys reachable only through the ratings link, eleven with a second pointer). Reading every *authorized* spelling proves only that set. The write path therefore distinguishes four evidence states and what each may do:

   | State | Meaning | First prediction write |
   | --- | --- | --- |
   | verified complete absence | complete coverage and every authorized spelling proven empty | proceeds on the work key |
   | no link evidence | no seeds (catalog-only, Watchlist, Discovery), every authorized spelling proven empty | proceeds under the **narrower write policy below** |
   | known unresolved candidate | a ratings-only candidate key that is not settled as below or beyond the Film | deferred |
   | unreadable, held or moved evidence | any read failed, a marker is held or a token moved | deferred |

   **Narrower write policy (an amendment of the ADR 0216 6b attribution claim for the prediction write path only, put to the owner).** For a Film with no link evidence, ordinary first-prediction work may proceed when every **authorized** spelling is proven empty under the commit fence of decision 8. The fence covers authorized spellings; it cannot see an unauthorized historical key, which is exactly the AIR-627 class. Residual risk: such a key could later be found to belong to the Film, producing a duplicate that is then diagnosed and deferred, never merged. Without this narrower policy every no-seed Film (probably the large majority of the catalogue; the census sizes it) would be deferred, which removes ordinary first-prediction availability. The owner decides between this policy and deferring no-link-evidence Films, with the census numbers (affected class and avoidable work), before implementation.

### E. Proof freshness and the commit fence

7. **Fresh proof at every step.** The proof (identity, alias set, holder observation, coverage token) is re-established at rebuild, **re-read at selection** and **re-read in the guarded submit before any write**; a moved proof defers or refuses and never writes. A persisted queue, manifest or stage from before the rollout that names a non-work spelling is revalidated at selection (dropped as `not_work_key`; its work reappears on the work key at the next rebuild); there is no mass rewrite of queue, manifest or stage rows. An optional final SELECT is **not** the guarantee: it is one more read, and a competing write can still land after it.
8. **The commit guarantee (required, DB-enforced).** What the existing batch does and does not do, by the code path. `saveMutable` reads the prediction authority **at write time** (`readPredictionAuthority`) and then calls `saveFingerprint` or `savePredictions`; each batch compares-and-swaps that **new** generation read. An alias holder written **between the earlier holder proof and that authority read** advanced the generation before the read, so the batch still commits: the existing CAS does not fail it. The interleaving that duplicates a lineage today is therefore: proof (no holder) at T0; a competing writer commits the other spelling at T1; this submit reads the generation at T2 and commits at T3 with `generation = T2's`. The existing guard also does not observe Film/Person claim, redirect or retirement movement or ratings-coverage movement, and `saveFingerprint` has no extra-statement hook at all (`savePredictions` has an optional hook that the staged-row deletion already uses).

   The required guarantee is a predicate evaluated **inside the commit batch, against the facts as they are at commit**, not carried from an earlier read: for the Film being written, **no other authorized spelling holds a pointer, fingerprint or lineage row**, evaluated over the live claim set (`film_external_id`, `film_redirect`, `tmdb_retirement_decision`) in the same statement. Because the claims are read in the commit, claim and redirect movement is covered by construction and no proof token has to be carried across the gap; the single-writer atomicity of one D1 batch serializes it against every other writer. It must hold for **every** writer of these tables: ordinary submit, held-stage drain, recovery settlement and the fingerprint writer, including a first fingerprint (a fingerprint written under the work key is a legitimate holder and creates no second lineage; a later prediction refused by the predicate leaves that fingerprint and its immutable body, with no cross-D1/R2 atomicity and no orphan-body removal promised).

   **Delivery and rollout, bounded and compatible.** The existing guard and CAS do not suffice (above), so a **schema fence is necessary**: a database trigger on the insert and update of `prediction_pointer`, `prediction_fingerprint` and `prediction_lineage` that aborts the statement when an *other authorized spelling* of the same Film already holds a row, gated by a control row (`off` / `enforce`, the `prediction_domain_cas` and ADR 0227 activation pattern). Rollout: (1) the migration applies the trigger with the gate `off` (a dormant, reversible install; applying it is an owner L3 operation, never part of a deploy); (2) the code ships the deferral and diagnostics (the work key, `not_work_key`, typed deferrals) and a read of the gate; (3) the owner activates `enforce`. A trigger is DB-enforced, so it also covers an **old invocation** that commits after deployment, which an optional predicate supplied by new code could not. Existing multi-holder Films are not hurt: the trigger rejects only an insert or update that would make a Film multi-holder or add to an already multi-holder Film, which is consistent with the deferral (deferred Films are not written), and a recovery settlement on such a Film is refused with its typed reason. Rollback is `enforce` to `off`, then the code. No new global producer pause. The staged-row extra statements compose unchanged: the trigger needs no hook. The approval scope this implies is a **new migration, an owner-approved apply and an owner-approved activation**, in addition to the code PR; there is no cost or risk choice that avoids it, because the owner direction requires prevention of duplicate lineage, not detection.
9. **Work semantics on the work key.** Currentness, profile and fingerprint freshness, fingerprint reuse, recovery denial (fingerprint and prediction, with mode), retry budget and record/lease guards are evaluated on the work key's stored version. Rebuild, `batch/start`, dry-run and `batch/submit` derive the same `requiredWork`. A new version is written under the work key and continues its lineage.
10. **Bounded reads.** Identity, alias and pointer reads are set-based, chunked within D1 bind limits, with no per-Film statements, no full FilmAggregate per queue member and no catalogue ceiling; the AIR-630 allocation profile is not regressed (measured on a production-shaped offline fixture).

## Acceptance scenarios (for the implementation PR)

Both directions (holder under the lid with queue `tmdb_<n>`, and the opposite, the Outbreak lead); stale alias with a usable fingerprint (no second pointer, `prediction_only` on the holder); old profile; recovery-denied fingerprint on the holder; retry-only and exhausted retry; fingerprint-only and lineage-only holders; split facts (deferred, no retry consumed); equivalent and divergent dual pointers (deferred, diagnosed apart); genuine no holder (one queue item, one lineage); multiple lids; unreadable body; partial, held, moved and unavailable evidence; retired/TV key versus a surviving Film with a removed retired claim; no ratings seed; a competing alias write between the last read and the commit (batch commits nothing); the exact interleaving of decision 8 (proof with no holder, a competing alias write, then the submit's own authority read and commit: the batch commits nothing); claim, redirect or retirement movement between selection and commit; an old invocation committing after deployment with the gate `enforce`; a first fingerprint followed by a refused prediction; a retry record on the other spelling (exhausted, backoff, held, never reset or double selected); an explicit recovery intent on a multi-holder or unproven Film; fingerprint reuse that depends on the denial verdict; representative parity with `main` for multiple lids and a retired key versus its survivor; no link evidence versus verified complete absence versus a known unresolved candidate; a pre-rollout persisted queue, manifest and stage; diagnostics, queue, manifest and submit parity for each case.

## Alternatives considered

- **B. Keep the queue key and create a second pointer when stale.** Duplicate pointer and lineage; not selected by the owner.
- **Suppression only (PR #1130 as it stands).** Closes the current-alias case only; would need an explicit owner scope reduction and a separately defined remaining outcome.
- **Canonical-key migration.** Renames history; a separate L3 decision.
- **Explicit authority-selection rule for conflicts, or consolidation of equivalent holders.** Not selected; deferred until census evidence and a separate decision.

## Consequences

One work item and one continuing lineage per proven Film; a visible deferral state; extra proof reads at selection and submit; a schema fence (trigger and gate) with its own migration, apply and activation approvals (decision 8). Films with several holders wait until a later decision rather than receiving fresh work.

## Recovery and migration boundary

Design only. No data write, flag, schedule, migration or regeneration is authorized. A code rollback does not change stored pointers. The schema fence of decision 8 is a migration whose apply and activation each need an explicit owner approval. Any production census needs a separate owner Read GO.

## Evidence

- **Original decision:** owner direction A on PR #1130 (above); Concept Brief on AIR-712.
- **Implementation:** none for this record.
- **Dated verification:** not recorded. The unexecuted [census plan](../evidence/prediction/air-712-census-plan-2026-11-29.md).
- **Uncertainty:** production counts of alias-only, dual, split and no-seed Films; whether Outbreak is a real duplicate; the owner choice on the narrower write policy of decision 6, and approval of the schema fence of decision 8.

## Follow-ups

Implementation (PR #1130 rework or a new card) only after final owner disposition of this ADR. Consolidation of equivalent holders, any canonical-key migration and the availability choice of decision 6 (if the census shows one) are separate owner decisions.
