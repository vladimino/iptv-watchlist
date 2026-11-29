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
   - **No holder under any spelling:** the work key is the **existing queue representative**, deterministically `tmdb_<n>` when the Film has a trusted TMDB claim, otherwise its one trusted Letterboxd id. The queue admits **one** work item for the Film and never one per spelling; the other authorized spelling is not queued. First writes therefore create one lineage under one key.
   - **More than one holder spelling or any unproven state:** deferred (section C).
2. **Both spellings preserved.** No key, pointer, fingerprint, lineage or immutable body is renamed, copied, merged or deleted; there is no migration to a canonical key (a separate L3 decision if ever wanted). Reads and diagnostics report every authorized spelling and which one is the work key.

### B. Holder taxonomy (a queue entry is never a holder)

A spelling is classified from its own stored facts, never from queue membership:

| Class | Meaning | Work-key effect |
| --- | --- | --- |
| prediction holder | a readable `prediction_pointer` row with a verified body | holder |
| fingerprint-only | `prediction_fingerprint` row, no pointer | holder of a fingerprint: it becomes the work key, so the fingerprint is reused (`prediction_only`), never regenerated under another key |
| lineage-only | `prediction_lineage` rows, no pointer | holder: a pointer was replaced or removed; the key continues that lineage |
| pointer with unreadable body | pointer row whose R2 body is missing or unverifiable | **unproven** (deferred): never "current", never "absent" |
| retry-only | only a queue `retries` record | **not a holder** (as `predictionDiagnosticStorage` already treats it); the retry budget and exhaustion stay attached to the key the record names and are honoured when that key is the work key; a retry record on the non-work spelling is reported, not consumed or reset |
| active recovery intent | ADR 0201 stored id | the stored id the intent names is the work key (existing behaviour); denial of the actual stored version is preserved and a fingerprint denial is never downgraded to prediction-only |
| split facts | fingerprint under one spelling, pointer under the other (or lineage on another) | more than one holder spelling: deferred |
| none | all spellings proven empty | no holder (A1) |

### C. Deferral: every multi-holder or unproven state

3. **Default policy of this ADR: defer every multi-holder state, without choosing a write key.** Updating only one of two identical pointers would make them diverge, so even provably equivalent holders are not written. Diagnostics distinguish **equivalent** (same immutable body hash and lineage ancestry; same score alone is not equivalence, and equal prediction content still does not prove equal fingerprint, retry or recovery state, so equivalence is reported but never acted on), **divergent**, and **not comparable/unknown**. Any automatic consolidation or authority rule is deferred until census evidence and a **separate** owner decision; this ADR does not invent a merge algorithm or a winner.
4. **Deferral semantics.** A deferred Film: is visible (typed reason in `prediction_diagnostics`, the queue read model and the manifest refusal list); is not queued as ordinary work on any spelling; does not consume an automatic retry, a model call or a manifest slot; is never counted as current or as "no pending work" (diagnostics report `deferred`, distinct from `none`/`current`); and becomes eligible again through the **normal rebuild** when its cause is resolved (a single holder, completed proof, coverage complete). There is no manual clearing and no new global producer pause.
5. **Unproven identity is not absence.** `partial`, `unavailable`, moved, held, conflicting or retired-key evidence never permits a first write that could start a second lineage and never reads as "no holder". A **retired/TV key** (retire decision on the movie id, no restore) defers the Film, while a **valid surviving Film whose retired claim ADR 0216 already removes before conflict evaluation** is evaluated on the survivor's remaining claims and is eligible.

### D. Eligibility impact and G1 coverage

6. **G1 is not weakened** (ADR 0216 6b): coverage is `complete` only with a non-empty ratings-link seed set whose every seed is present; a Film with no seed (catalog-only, Watchlist, Discovery) has incomplete coverage. Two cases follow, and this ADR separates them rather than deferring a whole class:
   - **The Film's authorized alias set has one spelling** (one trusted claim, no other Letterboxd/TMDB claim): no second key can hold facts, so ordinary first-prediction work proceeds exactly as today. Coverage matters only for a *negative claim about other keys*, which is not made here.
   - **The alias set has two spellings and coverage is incomplete:** a holder under a spelling the proof cannot enumerate may exist unobserved. The census must count these Films (catalog-only, Watchlist, rated, with and without a holder) before implementation. The ADR proposes the safe default: such a Film proceeds as ordinary work **only when both authorized spellings were read directly and found proven-empty or single-holder** (the direct per-key reads of decision 7, not the candidate discovery), because the two spellings are exactly the authorized set; candidate discovery incompleteness is about keys the claims do not authorize, which this policy never treats as holders. If the census shows a material class that cannot meet this, the availability trade-off (defer it, or accept ordinary work) goes to the owner with its numbers; nothing is decided silently.

### E. Proof freshness and the commit fence

7. **Fresh proof at every step.** The proof (one read-set: identity, alias set, pointer and record observation, coverage token) is re-established at rebuild, **re-read at selection** and **re-read in the guarded submit before any write**; a read-set moved since an earlier step defers or refuses, never writes. A persisted queue, manifest or stage from before the rollout that names a spelling is revalidated at selection (a non-work spelling is dropped from selection as `not_work_key` and its work reappears under the work key on rebuild); old invocations keep their existing guards, and no mass rewrite of queue, manifest or stage rows is performed.
8. **The authoritative commit.** The existing batch closes the race **within the prediction domain**: the global generation compare-and-swap means any competing pointer, fingerprint or lineage write to any key after the last read (another alias holder, another first write) makes the batch commit nothing, and the lease/epoch/gate-token guard keeps its meaning. It does **not** observe movement in other domains (Film/Person claims, redirects, retirement decisions, ratings-link coverage). Closing that needs a **scoped change**: an in-batch predicate supplied through the commit-extra hook (the ADR 0227 pattern) that holds only while the Film's claim set, redirect/retirement state and the coverage token equal the proof's, for **all** relevant writers (the ordinary submit, the stage drain, recovery confirm settlement, the fingerprint writer). That change touches a shared writer batch and needs its own implementation approval after acceptance of this ADR; if the owner prefers not to touch the batch, the residual window (identity moving between the last SELECT and the commit, statement-adjacent) must be accepted explicitly as a documented limitation. Existing lease, epoch, manifest, idempotency, profile and contract guards are unchanged.
9. **Work semantics on the work key.** Currentness, profile and fingerprint freshness, fingerprint reuse, recovery denial (fingerprint and prediction, with mode), retry budget and record/lease guards are evaluated on the work key's stored version. Rebuild, `batch/start`, dry-run and `batch/submit` derive the same `requiredWork`. A new version is written under the work key and continues its lineage.
10. **Bounded reads.** Identity, alias and pointer reads are set-based, chunked within D1 bind limits, with no per-Film statements, no full FilmAggregate per queue member and no catalogue ceiling; the AIR-630 allocation profile is not regressed (measured on a production-shaped offline fixture).

## Acceptance scenarios (for the implementation PR)

Both directions (holder under the lid with queue `tmdb_<n>`, and the opposite, the Outbreak lead); stale alias with a usable fingerprint (no second pointer, `prediction_only` on the holder); old profile; recovery-denied fingerprint on the holder; retry-only and exhausted retry; fingerprint-only and lineage-only holders; split facts (deferred, no retry consumed); equivalent and divergent dual pointers (deferred, diagnosed apart); genuine no holder (one queue item, one lineage); multiple lids; unreadable body; partial, held, moved and unavailable evidence; retired/TV key versus a surviving Film with a removed retired claim; no ratings seed; a competing alias write between the last read and the commit (batch commits nothing); identity/claim/coverage movement between selection and submit; a pre-rollout persisted queue, manifest and stage; diagnostics, queue, manifest and submit parity for each case.

## Alternatives considered

- **B. Keep the queue key and create a second pointer when stale.** Duplicate pointer and lineage; not selected by the owner.
- **Suppression only (PR #1130 as it stands).** Closes the current-alias case only; would need an explicit owner scope reduction and a separately defined remaining outcome.
- **Canonical-key migration.** Renames history; a separate L3 decision.
- **Explicit authority-selection rule for conflicts, or consolidation of equivalent holders.** Not selected; deferred until census evidence and a separate decision.

## Consequences

One work item and one continuing lineage per proven Film; a visible deferral state; extra proof reads at selection and submit; a possible scoped change to the pointer commit batch (decision 8). Films with several holders wait until a later decision rather than receiving fresh work.

## Recovery and migration boundary

Design only. No data write, flag, schedule, migration or regeneration is authorized. A code rollback does not change stored pointers. The commit-batch change of decision 8 would be code with its own approval. Any production census needs a separate owner Read GO.

## Evidence

- **Original decision:** owner direction A on PR #1130 (above); Concept Brief on AIR-712.
- **Implementation:** none for this record.
- **Dated verification:** not recorded. The unexecuted [census plan](../evidence/prediction/air-712-census-plan-2026-11-29.md).
- **Uncertainty:** production counts of alias-only, dual, split and no-seed Films; whether Outbreak is a real duplicate; whether the commit-batch predicate is acceptable to the owner.

## Follow-ups

Implementation (PR #1130 rework or a new card) only after final owner disposition of this ADR. Consolidation of equivalent holders, any canonical-key migration and the availability choice of decision 6 (if the census shows one) are separate owner decisions.
