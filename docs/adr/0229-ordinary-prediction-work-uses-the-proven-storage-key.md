# ADR 0229: Ordinary prediction work for a Film uses the one proven existing storage key; every multi-holder or unproven state is deferred with explicit diagnostics

**Status:** Proposed  
**Original decision date:** Not decided. Concept direction A selected by the Product Owner 2026-11-29 ([direction](https://github.com/vladimino/iptv-watchlist/pull/1130#issuecomment-7259592689)); this record is not an acceptance.  
**Recorded at:** 2026-11-29  
**Approval source:** not documented (final owner disposition pending; see the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate))  
**Related work:** [AIR-712](https://trello.com/c/pL31RhTn), [PR #1130](https://github.com/vladimino/iptv-watchlist/pull/1130) (suppression-only rule, on HOLD), [Concept Brief](https://trello.com/c/pL31RhTn#comment-6b0c5c25b8d098f871e64959); done prerequisites on the card: [AIR-647](https://trello.com/c/WKSwJOwm), [AIR-648](https://trello.com/c/zh0cfDWK); diagnostics [AIR-657](https://trello.com/c/PGdhP4Ci)  
**Supersedes:** None  
**Amends (only if accepted):** [ADR 0201](0201-recovery-admits-stored-letterboxd-id-via-catalog-film.md) is extended from owner recovery cohorts to ordinary work (the meaning of its recovery text does not change). [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md) G1 identity and coverage **read** contract is applied unchanged; decision 6 proposes one **write-specific qualification** of its 6b attribution claim for the prediction write path (an amendment of 0216 for that path only, if the owner chooses it). Eventual implementation owes updates to [prediction-runner](../reference/api/prediction-runner.md), the MCP reference, [prediction operations](../runbooks/prediction-operations.md) and, if the flow changes, the [prediction pipeline diagram](../architecture/prediction-pipeline.md); none are changed by this design-only record.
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
| retry-only | only a queue `retries` record | **not a holder** (as `predictionDiagnosticStorage` treats it), but never bypassed by a change of key. A retry record in **backoff** on any authorized spelling defers the Film until the backoff ends (`retry_pending_other_spelling`). An **exhausted** record is not time-lapsing: the existing exhaustion and recovery semantics apply unchanged and the Film stays exhausted (not selected, not reset, not re-keyed) until those semantics lift it; the record keeps its key and is reported on the work-key view. A held record likewise defers. Never selected twice |
| active recovery intent | ADR 0201 stored id | **precedence:** an explicit owner recovery intent applies only while its stored id is the Film's single proven holder; when the Film is multi-holder or unproven the intent stays pending with a typed reason (`recovery_deferred_multi_holder` / `_unproven`) and is neither applied to an arbitrary spelling nor silently downgraded. Denial of the actual stored version is preserved, and a fingerprint denial is never downgraded to prediction-only |
| split facts | fingerprint under one spelling, pointer under the other (or lineage on another) | more than one holder spelling: deferred |
| none | all spellings proven empty | no holder (A1) |

### C. Deferral: every multi-holder or unproven state

3. **Default policy of this ADR: defer every multi-holder state, without choosing a write key.** Updating only one of two identical pointers would make them diverge, so even provably equivalent holders are not written. Diagnostics distinguish **equivalent** (same immutable body hash and lineage ancestry; same score alone is not equivalence, and equal prediction content still does not prove equal fingerprint, retry or recovery state, so equivalence is reported but never acted on), **divergent**, and **not comparable/unknown**. Any automatic consolidation or authority rule is deferred until census evidence and a **separate** owner decision; this ADR does not invent a merge algorithm or a winner.
4. **Deferral semantics.** A deferred Film: is visible (typed reason in `prediction_diagnostics`, the queue read model and the manifest refusal list); is not queued as ordinary work on any spelling; does not consume an automatic retry, a model call or a manifest slot; is never counted as current or as "no pending work" (diagnostics report `deferred`, distinct from `none`/`current`); and becomes eligible again through the **normal rebuild** when its cause is resolved (a single holder, completed proof, coverage complete). There is no manual clearing and no new global producer pause.
5. **Unproven identity is not absence.** `partial`, `unavailable`, moved, held, conflicting or retired-key evidence never permits a first write that could start a second lineage and never reads as "no holder" (the evidence states and the narrower write policy for a Film with no link evidence are in decision 6). A **retired/TV key** (retire decision on the movie id, no restore) defers the Film, while a **valid surviving Film whose retired claim ADR 0216 already removes before conflict evaluation** is evaluated on the survivor's remaining claims and is eligible.

### D. Eligibility impact and G1 coverage

6. **Evidence states for a first prediction write, and the policy still open for the owner.** ADR 0216 6b stands as a read contract: ratings-link coverage is `complete` only with a non-empty seed set whose every seed is present in a successfully read index, and **one authorized spelling does not prove that no other key holds facts** (the AIR-627 audit found 15 historical pointer keys reachable only through the ratings link, eleven with a second pointer). The write path distinguishes these states, which must not be conflated:

   | State | Meaning | First prediction write |
   | --- | --- | --- |
   | verified complete absence | the link index was read, the seed set is non-empty and every seed is present, every candidate is settled, every authorized spelling is proven empty | proceeds |
   | authorized seeds absent from a **successfully read** index | the Film has authorized spellings, the index was read, and no seed of them is in it (no link evidence) | **the open owner choice below** |
   | truly empty authorized set | no authorized spelling at all | nothing to write: not a Film for this purpose |
   | known unresolved candidate | the traversal found a candidate that is not settled | deferred |
   | unreadable or held index, moved token, partial traversal | the evidence cannot be read or changed | deferred, never absence |

   A **stale unique holder** is not unproven: it is ordinary work on the holder's key (decision 4), subject to the commit invariant of decision 8. The multi-holder deferral is unchanged.

   **Open owner choice.** Whether a Film whose authorized seeds are absent from a successfully read index may receive ordinary first-prediction work when every authorized spelling is proven empty at commit (a **write-specific narrowing of 6b**, residual risk: an unauthorized historical key of the AIR-627 class could later turn out to belong to the Film, producing a duplicate that is then diagnosed and deferred, never merged), or is deferred. This record stays Proposed until the owner chooses.

   **Census scale, 2026-11-29 20:13 UTC** ([evidence](../evidence/prediction/air-712-census-2026-11-29.md)). One claims-known proxy of 13,629 Films, not the eligible population and not a G1 coverage verdict. The operator's seed class (empty seed list, or no seed string in the link index) is not complete G1 evidence. `someSeedAbsent` is 0 on this cut. That is a measured empty partial-absence bucket, not a read failure, and it is not the unresolved-candidate bucket (1,459). `filmsWithOnlySettledCandidates` is 0 because films with an empty candidate list are counted in `filmsWithNoCandidates` (12,170). Verified complete absence is unknown, not measured. No-seed Films are 11,707 (85.9% of the proxy only). Of those, 4,569 already have one holder. The open class, no holder and no seed, is 7,138, all one spelling and admission-only; dual-spelling no-holder no-seed is 0. The 4 unproven Films and the 26 multi-holder Films (all 26 with a different stored hash) stay in the deferral of concept A. A unique holder (5,875) is not labeled stale: currentness was not read. Eighteen Films have a holder and a pending key on the other spelling; that is not a count of spare model calls.

   **What a missing seed is.** A successfully read index and a missing seed are not themselves a deferral. That includes ordinary work on a proven unique holder. A known unresolved attribution, a conflict, and unavailable, held or moved proof stay deferred. Partial seed absence, if a later cut observes it, is the same deferral as a known unresolved attribution. It is not a failed read and it is not absence. No personal-rating prerequisite is added. ADR 0216 read verdicts stay as they are. Title and year are not used to guess an identity.

   **Preliminary recommendation, not an acceptance.** Allow the first prediction for the open class (index read succeeded, every authorized seed absent, every authorized spelling proven empty). The same batch that writes must re-check the ratings marker generation, the link-document etag, and the bound missing-seed condition, so a link or candidate that appears between the proof and the commit aborts the write. Defer a known unresolved attribution, unproven evidence, and held or moved coverage. Do not reopen concept A or the multi-holder deferral.

### E. Proof freshness and the commit fence

7. **Fresh proof at every step.** The proof (identity, alias set, holder observation, coverage token) is re-established at rebuild, **re-read at selection** and **re-read in the guarded submit before any write**; a moved proof defers or refuses and never writes. A persisted queue, manifest or stage from before the rollout that names a non-work spelling is revalidated at selection (dropped as `not_work_key`; its work reappears on the work key at the next rebuild); there is no mass rewrite of queue, manifest or stage rows. An optional final SELECT is **not** the guarantee: it is one more read, and a competing write can still land after it.
8. **The commit invariant (single, with D6).** A prediction or fingerprint write for Film F under key K commits only if, **evaluated inside the same atomic batch against facts as they are at commit**:
   - **(positive)** K is still a trusted, non-conflicting claim of the **intended survivor** F (the proof's owner), F is not a redirect source and its TMDB movie is not retired, and F's claim set equals the proof's (the claim rows of F for the two schemes, compared by value; D1-representable as an ordered `group_concat` or a row-count and value comparison against bound proof values);
   - **(negative)** no other authorized spelling of F holds a pointer, fingerprint or lineage row;
   - **(coverage)** every proof that relied on ratings coverage rechecks that coverage inside the batch, not only a first write in the open class of decision 6. That includes verified complete coverage and ordinary work on a unique holder. The ratings marker generation, the link-document `etag` and any fact-record `etag` the proof read still equal the bound values, and the settlement the proof claimed (every seed present, or every bound seed absent) still holds. A link or candidate that becomes unresolved after the proof, or a holder proof that is revoked, aborts the batch even when the negative holder predicate is still true. All of these are D1 columns.

   What the existing code does and does not do. `saveMutable` reads the prediction authority **at write time** and then calls `saveFingerprint` or `savePredictions`, each of which compares-and-swaps that **new** generation, so a competing alias write before that read (T0 proof, T1 competing commit, T2 authority read, T3 commit) does not fail the batch. The batch also does not observe identity or coverage movement, and `saveFingerprint` has no extra-statement hook (`savePredictions` has an optional one, used by the staged-row deletion). **A single live join of "other authorized spellings hold nothing" does not suffice by itself**: after a claim of K is revoked, made conflicting, redirected or moved to another Film G with no holder, "no other authorized spelling holds a row" can still be true although K no longer belongs to F. The positive predicate is what closes that, and coverage is what closes a new unresolved ratings candidate. Neither is claimed to be solved by one join.

   **Prevention versus later conflict.** The invariant prevents a prediction write from **creating** a duplicate lineage. A conflict **introduced later** by a legitimate identity merge or promotion (two spellings that each already hold facts become one Film) is not rewritten or consolidated: it is diagnosed and the Film is deferred (decision 3).

   **How the writer satisfies it.**
   - **P. Proof carried into the batch.** New code supplies the positive, negative and coverage predicates with bound proof values through the existing commit guard and the commit-extra hook, extended to `saveFingerprint`, composed with (never replacing) the staged-row extras. It is atomic and exactly the invariant. An old invocation that still carries a guard is excluded by the existing lease-epoch handover: the rollout advances the epoch, and that batch commits nothing. An old runtime that never carried a guard is not stopped by new code. The audit below does not find a reachable production fact writer of that kind. The implementation proves that again before rollout. No pause, no migration and no further investigation are the default.
   A schema trigger on the three fact tables was compared and is not part of this decision. It cannot see the proof's identity or the ratings coverage token.

   **Writer audit, 2026-11-29, `main` at `002cd53d`.** The only statements that insert, replace or delete `prediction_pointer`, `prediction_fingerprint` or `prediction_lineage` are `savePredictions` and `saveFingerprint` in `src/prediction-d1.js`. The batch item path passes a guarded environment into both: `writeFingerprint(guarded, ...)` (`enrichment.js`, which then calls `saveJSON` with that same environment) and `saveJSON(guarded, ...predictions.json)`. The guarded object is built at the submit and the progress entry with `COMMIT_GUARD` set to the run id, epoch and gate token. `worker.js` `saveJSON` calls `saveMutable` on the request environment. That is a potential unguarded sink. This audit does not show a separate production caller that reaches a fingerprint or predictions key through it. Profile, queue, run and lease writes do not touch the three fact tables. `prediction_recovery_intent` is a different table. `src/prediction-repository.js` is the offline importer's own database, not this domain.

   **What the handover does and does not stop.** The existing epoch handover fails a batch that carries a guard whose epoch no longer matches. It does not stop an old invocation that never carried a guard. This audit names `worker.js` `saveJSON` as a sink and does not name a reachable production caller of a fingerprint or predictions key through it. The implementation proves that again before rollout. No pause, no migration and no further investigation are the default.

   **Minimal close.** Both fact saves carry the bound identity, work-key and coverage predicates of this decision in the same batch, composed with the existing generation compare-and-swap, the commit guard and the stage extras. A missing or mismatched proof or guard aborts in D1. A presence test of `COMMIT_GUARD` alone is not that predicate.

   **Recommendation (a proportionate default, not an owner decision).** The proof carried into the batch is the invariant, with the lease-epoch handover for invocations that carry a guard. No schema trigger.
9. **Work semantics on the work key.** Currentness, profile and fingerprint freshness, fingerprint reuse, recovery denial (fingerprint and prediction, with mode), retry budget and record/lease guards are evaluated on the work key's stored version. Rebuild, `batch/start`, dry-run and `batch/submit` derive the same `requiredWork`. A new version is written under the work key and continues its lineage.
10. **Bounded reads.** Identity, alias and pointer reads are set-based, chunked within D1 bind limits, with no per-Film statements, no full FilmAggregate per queue member and no catalogue ceiling; the AIR-630 allocation profile is not regressed (measured on a production-shaped offline fixture).

## Acceptance scenarios (for the implementation PR)

Both directions (holder under the lid with queue `tmdb_<n>`, and the opposite, the Outbreak lead); stale alias with a usable fingerprint (no second pointer, `prediction_only` on the holder); old profile; recovery-denied fingerprint on the holder; retry-only and exhausted retry; fingerprint-only and lineage-only holders; split facts (deferred, no retry consumed); equivalent and divergent dual pointers (deferred, diagnosed apart); genuine no holder (one queue item, one lineage); multiple lids; unreadable body; partial, held, moved and unavailable evidence; retired/TV key versus a surviving Film with a removed retired claim; no ratings seed; a competing alias write between the last read and the commit (batch commits nothing); the exact interleaving of decision 8 (proof with no holder, a competing alias write, then the submit's own authority read and commit: the batch commits nothing); claim, redirect or retirement movement between selection and commit; a runner that started on old code and still carries a guard, after the lease epoch advances (its batch commits nothing); a first fingerprint followed by a refused prediction, with an unreferenced immutable body left behind and no claim of cross-store atomicity; a retry record on the other spelling (exhausted, backoff, held, never reset or double selected); an explicit recovery intent on a multi-holder or unproven Film; fingerprint reuse that depends on the denial verdict; representative parity with `main` for multiple lids and a retired key versus its survivor; no link evidence versus verified complete absence versus a known unresolved candidate; a pre-rollout persisted queue, manifest and stage; diagnostics, queue, manifest and submit parity for each case.

## Alternatives considered

- **B. Keep the queue key and create a second pointer when stale.** Duplicate pointer and lineage; not selected by the owner.
- **Suppression only (PR #1130 as it stands).** Closes the current-alias case only; would need an explicit owner scope reduction and a separately defined remaining outcome.
- **Canonical-key migration.** Renames history; a separate L3 decision.
- **Explicit authority-selection rule for conflicts, or consolidation of equivalent holders.** Not selected; deferred until census evidence and a separate decision.

## Consequences

One work item and one continuing lineage per proven Film; a visible deferral state; extra proof reads at selection and submit; the commit invariant of decision 8 (proof carried into the batch, and a lease-epoch handover for a guard that is already present). No schema trigger. Films with several holders wait until a later decision rather than receiving fresh work.

## Recovery and migration boundary

Design only. No data write, flag, schedule, migration or regeneration is authorized. A code rollback does not change stored pointers. Decision 8 does not add a schema migration. The production census already ran once under its own Read GO; this record does not authorize another.

## Evidence

- **Original decision:** owner direction A on PR #1130 (above); Concept Brief on AIR-712.
- **Implementation:** none for this record.
- **Dated verification:** [census](../evidence/prediction/air-712-census-2026-11-29.md), 2026-11-29 20:13 UTC, one Read GO. Proxy counts only.
- **Uncertainty:** the owner choice of decision 6 (recommendation recorded, not accepted); verified complete absence (not measured; `filmsWithOnlySettledCandidates` 0 is not that count); current versus stale among the 5,875 unique holders; whether the 26 different stored hashes are different prediction content; whether the 18 other-spelling pending keys were spare model calls. The decision 8 audit does not find a fact writer that needs a schema trigger. Outbreak as a named row was not identified by this aggregate.

## Follow-ups

Implementation (a rework of PR #1130 or a new card) only after the owner disposition of this ADR, which includes decision 6. Decision 6 is not a later follow-up. Consolidation of equivalent holders and any canonical-key migration stay separate owner decisions.
