# ADR 0261: A same-generation foreign unfinished `cheap_pass` status is no veto on interrupted Discovery recovery; the D1 recovery-proof snapshot and its pinned admission decide

**Status:** Accepted  
**Original decision date:** 2026-12-16 (option D)  
**Recorded at:** 2026-12-16, design pinned to `main` `b56c54c`, revised after two independent design reviews of the same day and accepted at reviewed HEAD `066497866d1c`  
**Approval source:** [Final Product Owner decision recorded by the Delivery Controller, ADR 0261 Accepted, option D, 2026-12-16](https://github.com/vladimino/iptv-watchlist/pull/1654#pullrequestreview-6372183639) (the owner replied «принимаем» to the final disposition at reviewed HEAD `066497866d1c6ae5ac269fe54076951c50d80f2c`), after the [independent design delta PASS](https://github.com/vladimino/iptv-watchlist/pull/1654#pullrequestreview-6372146004). Direction: [owner direction approving concept D on AIR-952](https://trello.com/c/WT9qE01C#comment-6b224b03112cfa5768eb6c7e) and the [Concept Review](https://trello.com/c/WT9qE01C#comment-6b22427b195ef8b58f2abebf). Acceptance authorizes the agreed implementation without a separate Implementation GO and authorizes no manual production operation.
**Related work:** [AIR-952](https://trello.com/c/WT9qE01C); [AIR-880](https://trello.com/c/F525Ultr) and [AIR-881](https://trello.com/c/blyeiGNq) (the earlier recovery records); [AIR-946](https://trello.com/c/HMHo39uc) (overlapping failure-classification work, coordinated, not a dependency)  
**Supersedes:** None as a whole. Amends the clauses listed in "What changes and what is kept": [ADR 0088](0088-guarded-interrupted-discovery-recovery.md) decision 3, [ADR 0250](0250-interrupted-recovery-prior-settled-proof-and-held-reevaluation.md) decisions 1 and 2, and [ADR 0251](0251-first-generation-interrupted-recovery-proof.md) (adds the same-generation shape to the dedicated D1 snapshot proofs and the refusal write contract of decision 3a to both of them; its prior-generation conditions are unchanged).  
**Superseded by:** None  
**Partially superseded by ADR 0289:** [ADR 0289](0289-retire-the-exclusive-projector-window-fences.md) (Accepted 2026-12-23; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2078#issuecomment-8013635945)): only the window guard of decision section 2. The rest of this record stands.  

## Context

On 15 December 2026 the Discovery series of programme run `e99e4faa…` stopped `paused`/`interrupted` (hop `ec4c5987…`) and the Workflow recovery held it with `owner_investigation`. The recovery gate refused with `status_other_hop`: the stored `discovery_status` is a `cheap_pass` status **without `finishedAt`** written by an earlier hop `415111c6…` of the **same** generation. [`interruptedCheckpointProof`](../../src/discovery.js) refuses any foreign status that is not finished (ADR 0250 decision 1; the rationale in the code and in ADR 0250 decision 2 is that such a hop "may have died after its status write with its own commit sequence in flight"). The refusal is permanent: it recurs on every later pass, so the series stays held until the next generation. The primary resource failure behind the deaths is a separate, still-open RCA ([evidence](../evidence/discovery/air-952-discovery-resource-failure-2026-12-15.md)); this ADR neither depends on it nor addresses it.

Two things about the code today matter for the design:

1. **The dedicated D1 machinery exists but is not reached for this shape.** ADR 0251 added `readRecoveryProofSnapshot`, `priorGenerationEvidence` (admission kinds `held`, `reconcile`, `gate`, `advance_pre`, `advance_post`, `report`), `recoveryLateVeto`, and atomic pins (`recoveryPinSql`: discovery `generation`, pointer run and generation, exact lease or no live lease, owner identity, plus the record-revision compare-and-swap). They run only when the legacy proof refused with `status_generation` and the authority is D1. A same-generation unfinished foreign status refuses earlier, with `status_other_hop`, so it never reaches them.
2. **The safety argument must be stated with the actual fences, not a universal one.** The Discovery resolver lease and the discovery `generation` fence the Discovery D1 writers of status, checkpoint, decisions, admissions and slots. They do **not** fence everything the recovery hop can touch: the continuation and the Workflow record are compare-and-swap records (`saveOwnedContinuation` etag/hop, Workflow `revision`), and canonical Film admission is a separate fenced write path (below). The decision rests on these boundaries as they are.

## Decision

Concept D, as directed by the owner: **a same-generation foreign *unfinished* `cheap_pass` status is neither an independent veto nor an independent proof.** Eligibility is decided by the shared D1 evidence predicate on one coherent snapshot, and the action is taken by the pinned write of the admission context it runs at. This ADR does not reopen the concept choice, add a delay, queue, scheduler, cap, flag, schema, store, executor mode or manual operation, and does not rewrite the legacy proof shapes.

### What changes and what is kept

| Provision | Disposition |
| --- | --- |
| [ADR 0088](0088-guarded-interrupted-discovery-recovery.md) decision 3 ("Another hop's finished status is not proof") and [ADR 0250](0250-interrupted-recovery-prior-settled-proof-and-held-reevaluation.md) decision 1 (the foreign status must be finished) and the unfinished-status rationale of decision 2 | **Amended for one shape only**: under **D1 authority**, through an admission context, a foreign `cheap_pass` status **of the current generation without `finishedAt`** is evaluated by the dedicated evidence below instead of refused as `status_other_hop`. Every other foreign unfinished, newer, malformed or unattributed status keeps its refusal. The legacy R2-authority branch of `assessInterruptedRecovery` and the HTTP stop are unchanged. |
| ADR 0250 decision 1's finished same-generation `prior_settled` shape and the same-hop shapes (`cheap_pass`, `partial`, `status_finished`) | **Unchanged**, byte for byte. A **same-hop finished** status keeps its distinct `status_finished` refusal and settlement semantics; this ADR adds no new reconciliation operation for it. |
| [ADR 0251](0251-first-generation-interrupted-recovery-proof.md) decisions 1.3 (`P` differs from `C`, earlier by both columns) and 1.4 (the status is finished), 1.5 (ordering against the current generation) | **Kept and not extended.** They remain the conditions of the prior-generation shape only; this ADR does not apply them to `P = C` and does not copy the ordering conditions to it. An attributed **earlier published settled** `P` stays eligible under ADR 0251; the "other generation refused" wording below means refused unless that shape applies. |
| ADR 0251 decisions 2–4 (dedicated one-batch snapshot, admission contexts, atomic pins, late veto, transient drift) | **Kept and reused** for the new shape. The snapshot and the pins are limited to the proofs that go through the snapshot (`prior_generation_settled` and the new shape); legacy shapes keep today's writes. |
| ADR 0250 decision 2 (orphan-resume contract), decision 3 (held re-evaluation) | **Kept.** Decision 2 is restated below against the actual fences. |
| ADR 0235 / 0088 decision 1: HTTP stop, Workflow-only recovery; four attempts, 1/5/15/60-minute backoff, quarantine; EPG priority; generation and authority boundaries | **Unchanged.** |
| ADR 0256 Film admission contract and the Film contract | **Unchanged.** |

The amendment links in ADR 0088, 0250 and 0251 and the registry were recorded together with this ADR's acceptance; the original decisions and approval provenance of those records are preserved.

### 1. The evidence predicate of the new shape (`P = C`)

The shape is evaluated by a branch of the shared `priorGenerationEvidence` machinery that reuses its snapshot, its row and payload agreement checks and its admission contexts. It is reached when the authority is D1, the admission names a context, and the legacy proof refused with `status_other_hop` (an unfinished foreign status) as well as, unchanged, `status_generation`. It accepts only when **every** fact holds on the single coherent snapshot (no earlier separate read of the same record):

1. The authority is D1, `ready`, `open`, transfer idle or committed; the interrupted record's generation `C` equals the authority's published pin and the `published_epg_authority` pointer, and `published_epg_generation` has a row for `C` with `phase` `published`. The existing `generation_mismatch` checks apply.
2. `discovery_status` and `discovery_checkpoint` agree: one programme run (`C`), one hop id `H′`, the same payload text; payload identities equal their row columns. A disagreement, an unparseable payload or a missing row refuses.
3. `H′` is a hop id different from the interrupted record's hop `H`. A status naming `H` is outside the new shape: the new branch does not accept it, and the legacy same-hop branches give their own verdict unchanged (`status_finished` when finished).
4. **Unfinished means the field is absent.** `finishedAt` is `null` or missing. A present but empty, non-string or unparseable `finishedAt` is **malformed (`status_malformed`)**, never "absent"; a present parseable `finishedAt` is a finished status and goes to the existing finished-shape branch.
5. **Exactly one permitted stage:** `checkpoint` equals `cheap_pass`, the hop-marked status the chunk writes before TMDB work. Any other unfinished checkpoint value refuses as `status_other_hop` until a concrete need and a material extension are approved.
6. **Chronology without a waiting rule.** `startedAt` is a parseable timestamp; it is not later than the interrupted record's own `at` and not in the future of the admission clock. No minimum age and no wall-clock wait is required or added. The publication stamps of `C` are not used to order the status (the run id equality is the attribution); the existing guard that the record's `at` is not earlier than `C.created_at` (ADR 0251 decision 1.5, last clause) is kept.
7. The continuation (read in the same snapshot) is `paused`/`interrupted`, names `C`, and carries the hop `H`, `at`, `interruptions` and revision the caller evaluated; the Workflow record names `C` with the instance, series and revision of the context.
8. Every existing guard: `remainingChunks` at least 1, no future `retryAt`/`nextCatchUpAt`, a well-formed budget, EPG `complete`, no quarantine; the lease condition belongs to the admission context (decision 2), not to the evidence.

Diagnostics and every external read (`sync.json`, `programme.json`, the source ledger run id, the diagnostics ring) remain **veto-only** (`recoveryLateVeto`); their absence is never positive evidence, a positively observed claim on the hop's checkpoint vetoes.

### 2. Admission contexts and pinned writes (as ADR 0251 decisions 3 and 4)

| Context | Lease | What the verdict is used for | Pins and guards on the write |
| --- | --- | --- | --- |
| Held re-evaluation (`clearHeldInterruptedRecovery`) and completed-instance reconcile (`reconcileInterruptedCompletion`) | **none**: no live lease at the snapshot and at commit (`noLiveLease`, DB clock) | clears the hold or arms/unholds/stops the Workflow record | Workflow `revision` compare-and-swap, discovery `generation`, pointer run **and** generation, no live lease at commit, existing window and priority guards; late veto re-read immediately before |
| Successor `gate` and `note` (before the lease), including the re-entry after a busy wait | none or expired (pre-lease exclusion) | the gate re-evaluates; the note step only stores the checkpoint identity (bookkeeping, never the evidence) | existing owner compare-and-swap of the note write; a stale verdict (owner, pointer or continuation moved) is transient: no attempt, no hold |
| `advance_pre` | none or expired | re-evaluates read-only before taking the lease | none (no write) |
| `advance_post`, the hop opening after takeover | **exactly the lease just acquired, unexpired on the DB clock** | a fresh coherent snapshot is read **after** the lease is held and compared with the original intended identities (status hop and run, checkpoint hop, continuation hop, `at`, `interruptions`, revision, `C`, pointer generation, owner) | continuation revision compare-and-swap, discovery `generation`, exact lease, pointer run and generation, exact owner (no hold, not quarantined), window and priority guards |
| `report` (read-only status, HTTP stop) | not an admission condition | reports `would_be_eligible` or the cause; the HTTP stop is not admitted for this proof | no write |

No live lease alone never proves that the old owner cannot write. A delayed fenced batch from the dead hop may have landed **before** the takeover; that is exactly what the post-takeover fresh snapshot and identity comparison observe (a moved status, checkpoint or continuation is a changed fact). After the takeover the old lease id fails every Discovery-fenced batch. Evaluated-record pinning uses generation coverage (every writer of the pinned records advances the discovery `generation` in its own batch; a writer-inventory test proves it) rather than redundant payload-hash SQL, unless a writer is found that escapes it.

### 3. Classification of outcomes

- **Stable evidence refusal:** malformed or unknown status/checkpoint, disagreement, unparseable `finishedAt`, a stage other than `cheap_pass`, a checkpoint positively claimed. It may become a durable hold only through the refusal write contract of decision 3a. An unavailable or failed snapshot, unknown transfer or authority state (including `loading`) and an unreadable or malformed ring are **not** a positively evaluated refusal on an attributable checkpoint: they fail closed for execution and defer, and install no durable hold on unproved identity.
- **Concurrent drift or contention (transient: busy, no attempt spent, no hold):** a lost compare-and-swap, a live or lost lease, a not-yet-due backoff, not-owner, a moved continuation, status, pointer or generation between snapshot and write. The existing vocabulary (`PRIOR_GENERATION_TRANSIENT`, `write_conflict`, `record_changed`) and handling at each context are preserved.
- **Late veto:** a positively observed checkpoint claim is a stable refusal; moved external facts (sync stage, run ids) follow the classification of `recoveryLateVeto` as it exists today.
- **Unknown write outcome:** a write whose result was not observed is resolved by authoritative readback of the same keys, not by an unconditional hold and not by assumption. Missing or contradictory admission **evidence** is a different case and refuses.

### 3a. The refusal write contract (a hold is bound to the evaluated facts)

Today the interrupted-gate paths and the interrupted-refusal path in `src/discovery-workflow.js` pass a precomputed verdict to `settleWorkflowIfOwner`, which **re-reads the latest Workflow state and compare-and-swaps that revision** with no continuation or pointer pin; `reconcileInterruptedCompletion` writes its refusal without the eligible pins. A continuation, status or pointer change after the refusal was read could therefore install a stale hold on a newer checkpoint even though the Workflow compare-and-swap succeeds. For the D1 snapshot proofs (the prior-generation shape and the new shape) the contract is:

1. **The evaluation returns its write witness separately from eligibility.** A positively evaluated stable refusal on an attributable coherent checkpoint returns the evaluated identity (Workflow revision, discovery `generation`, pointer run and generation, owner or no-live-lease context, continuation hop, `at`, `interruptions` and revision, status and checkpoint hop), so the caller does not have to re-read it.
2. **The refusal write carries that witness atomically:** the Workflow compare-and-swap is over the **evaluated** revision, never a freshly read one, in the same fenced batch as the pins of decision 2 (generation, pointer run and generation, owner or no live lease at commit, continuation revision), relying on the proven generation coverage of the status, checkpoint, continuation and Workflow writers. A pin or compare-and-swap that fails is drift: busy, no attempt, **no hold**, re-evaluate on the next pass.
3. **No snapshot, no hold.** A failed or unavailable snapshot, or an identity that moved between evaluation and write, never installs a durable hold; execution is not admitted and the pass defers (the existing transient handling and no-attempt rule).
4. **Per context:** held re-evaluation on a refusal **writes nothing** (the hold stays as stored). Gate and busy-retry refusals, the post-chunk interrupted refusal and the completed-instance reconcile refusal are bound to the **original evaluated checkpoint** and its witness, not to a refreshed revision. A late veto leaves an existing hold intact in the held context; in reconcile and `advance_post` a veto is a conflict or busy outcome, not a new unconditional hold. A failure of the post-takeover fresh re-evaluation releases the lease and is busy, not a hold.
5. Legacy proof behaviour and its refusal writes are unchanged; no new state, store or time delay.

### 4. Writer safety stated with the actual boundaries

Safety is the orphan-resume contract (ADR 0250 decision 2) argued per writer family, **not** a universal fence:

- **Discovery D1 writers** (decisions with previous-hash compare-and-swap and readback, admissions with the count fence and readback, replay slots, binding, status and checkpoint) are fenced by the lease and the `generation`; after takeover the old lease id fails them.
- **Continuation and Workflow** are compare-and-swap records (etag/hop, `revision`), not lease-fenced; the pins of decision 2 and the revision compare-and-swap protect them, and wake/event writers are part of the writer inventory.
- **Canonical Film admission** is not under the Discovery lease. The live path is `admitDiscoveryFilms` → `reconcileDiscoveryMovie` → `admitUnified` → `admitTmdbOnly` (ADR 0256), one fenced batch whose in-batch **current-source witness** (`tmdbOnlyStatements`: the `discovery_admission` row is `current` with the same generation, observation key and payload) and operation-key reservation decide the result. Interleavings: an old owner's admission whose source is **still current** may legitimately commit after the Discovery takeover (same idempotent target); one whose source has **moved** fails the witness and does not commit. The invariant is **one canonical Film and one trusted `tmdb` claim for the TMDB id and no duplicate applied effect**; reservations have legitimate attempt and history outcomes and a Film that is already present may need no receipt, so "exactly one receipt" is not claimed. A lost commit response after the applied tail is resolved by readback by operation key; receipt contention retries by the existing rules.
- **Localization / sweep:** where a durable localization position exists it advances by compare-and-swap, otherwise the isolate fallback applies, and the pending obligations are derived from stored rows. A moved cursor is therefore not a no-op: a repeat re-derives the pending obligations, applies each at most once, and handles the cursor wrap and a lost compare-and-swap. No obligation is lost.
- **Successor progress:** the successor resumes from the last summarized cursor (lost work, not a lost cursor; the cheap-pass status carries no cursor). A deterministic poison chunk repeats until the interruptions limit and quarantine, unchanged.

### 5. Bounded recovery is unchanged

Four attempts, 1/5/15/60-minute backoff, `recovery_exhausted` quarantine, EPG priority, the HTTP stop, generation and authority boundaries stand. A deterministic poison chunk still dies visibly and quarantines.

```mermaid
flowchart TD
    snap["One coherent D1 snapshot: authority, status, checkpoint, continuation, workflow, lease, pointer"] --> ev{"Evidence predicate"}
    ev -->|"stable malformed, unknown or contradictory"| hold["Evidence refusal: hold, only against the evaluated identity"]
    ev -->|"eligible"| ctx{"Admission context"}
    ctx -->|"held or reconcile, no lease"| wf["Workflow write: revision CAS, generation, pointer, no live lease at commit"]
    ctx -->|"gate or note"| note["Re-evaluate; note is bookkeeping, stale verdict is transient"]
    ctx -->|"advance, takes the lease"| fresh["Fresh snapshot after takeover, compare intended identities"]
    fresh -->|"identity moved or pin failed"| retry["Release lease: busy, no attempt, no hold"]
    fresh -->|"same identities"| open["Opening write: continuation CAS, generation, exact lease, pointer, owner"]
    wf -->|"pin failed"| retry
    open --> chunk["Ordinary chunk with idempotent writers"]
    chunk --> rb["Unknown commit: authoritative readback"]
```

## Alternatives considered

Discussed on AIR-952 in the Concept Brief and Concept Review; only the Controller's concept D is selected, and this revision does not reopen the choice.

- **A (keep the refusal).** Leaves the generation held; the shape recurs on every generation that dies after its first status write. Not selected.
- **B′ (a larger 450 s budget for the recovery chunk).** Rejected in the Concept Review: it changes the resource envelope instead of the proof. Not selected.
- **C.** Not selected by the owner.
- **Pins and late veto for every legacy proof, or a rewrite of the legacy and R2 shapes.** Not approved by the owner direction and not needed; legacy shapes stay byte for byte unless a concrete need is demonstrated and a material extension approved. Not selected.
- **A synthetic status, a marker or a general recovery store.** More durable state for no stronger guarantee than the pins. Not selected.

## Consequences

A same-generation death after a `cheap_pass` status write resumes through the existing attempts instead of holding until the next generation. The cost is one more branch of the shared evidence predicate and the dispatch of `status_other_hop` to the snapshot for D1; the pins reuse the existing writers. The risk is that the argument depends on the idempotency of the canonical-admission and localization paths; the test plan makes that a tested property rather than an assertion. The ADR does not heal the primary resource failure, which stays INCONCLUSIVE.

## Recovery and migration boundary

Code-only: no schema, marker, flag, scheduled task, data or migration change. A code revert restores the refusal and does not undo a chunk that ran under this decision (its writes are the ordinary idempotent writes). This record authorizes no production operation: no manual chunk, retry, lease or budget reset, rollover, flag, Task or state edit. Any live recovery of the 15 December series would be the natural, unmodified Workflow path after the implementing delivery, with its own fresh-pin check.

## Evidence

- **Original decision:** [owner direction on AIR-952](https://trello.com/c/WT9qE01C#comment-6b224b03112cfa5768eb6c7e); [Concept Review](https://trello.com/c/WT9qE01C#comment-6b22427b195ef8b58f2abebf); [independent design review of this PR](https://github.com/vladimino/iptv-watchlist/pull/1654#pullrequestreview-6371876239).
- **Implementation:** none; this record is design only.
- **Dated verification:** [AIR-952 RCA evidence, 15 December 2026](../evidence/discovery/air-952-discovery-resource-failure-2026-12-15.md); code read at `main` `b56c54c`.
- **Uncertainty:** the primary resource failure (D1 overload versus a per-invocation budget) is not established. The exact localization cursor and obligation paths are to be confirmed line by line in the implementing delivery. Whether any writer escapes generation coverage is decided by the writer-inventory test.

## Test plan (offline, actual D1 paths on the SQLite stand-in over the migration chain)

1. **Positive path through the real record:** a same-generation foreign unfinished `cheap_pass` status plus an interrupted continuation and a held Workflow record: held re-evaluation clears the hold with its pins, the due tick creates the successor, `gate` and `note` run, `advanceDiscovery` takes the lease, the fresh snapshot matches, the opening write carries its pins, a chunk settles; no duplicate decisions, history, admissions, slots or Film rows.
2. **Refusal races on the real paths:** only the continuation or status moves, or only the pointer moves, between the refusal read and the Workflow compare-and-swap while the Workflow owner and revision are unchanged (gate, busy retry, post-chunk refusal, completed-instance reconcile): the stale hold is **not** installed, no extra attempt is spent and nothing runs without proof; the coherent snapshot unavailable or failing: no hold and no execution; held re-evaluation on a refusal writes nothing; a late veto in each context follows decision 3a.
3. **Contexts:** completed-instance reconcile (eligible with its pins and a refusal); busy re-entry in `waiting`; a note that moved because of a further death; report and the HTTP stop write and admit nothing.
4. **Identity and pin negatives, each transient with no attempt spent and no hold:** pre/post identity change (continuation, status, checkpoint, owner); pointer-only movement; a live foreign lease at commit; an expired successor lease at the opening write; held and reconcile revision compare-and-swap loss; a new generation. A fresh evidence refusal is not persisted against a changed continuation.
5. **Refusals, each with its own cause:** malformed, empty or non-string `finishedAt` (not treated as absent); future or unattributed foreign status; a stage other than `cheap_pass`; status/checkpoint disagreement; `H′ = H` (the new shape refuses it and the legacy same-hop verdict stands unchanged); status of a later or unpublished generation; unreadable ring or a positively observed checkpoint claim; `loading` transfer; quarantine. The valid existing prior-generation shape (earlier published settled `P`) and every legacy shape are tested separately and unchanged.
6. **Old-owner interleavings:** a delayed Discovery-fenced batch before takeover that lands (observed by the fresh snapshot) and one after takeover (fails); an old-owner continuation or Workflow compare-and-swap that legitimately wins **before** the successor opening (observed as drift by the fresh snapshot) versus one with a stale revision or hop **after** the opening (compare-and-swap loss); takeover alone does not invalidate non-lease compare-and-swap writes; canonical admission with a still-current source committing after takeover and with a moved source failing the witness; a lost commit response after the applied tail resolved by readback by operation key; receipt contention and retry; one canonical Film and claim, no duplicate applied effect.
7. **Localization:** cursor compare-and-swap loss, wrap, repeat after a moved cursor, derived pending obligations applied at most once, none lost.
8. **Writer inventory:** every writer of the pinned records (status, checkpoint, continuation, Workflow, including wake and event paths) advances the pinned counter or is a compare-and-swap on the pinned revision; repeated failure ends in quarantine; useful progress and resource headroom after recovery.

## Follow-ups

- The agreed implementation (the new shape on the existing D1 snapshot, the refusal write contract of decision 3a for both dedicated D1 snapshot proofs, and the test matrix) is delivered in its own PR(s) with independent exact-head review and CI; the owner's acceptance is its authorization.
- The implementing delivery updates the Discovery reference contracts, the architecture diagram of [Discovery and resolution](../architecture/discovery-and-resolution.md) and the [rollover runbook](../runbooks/discovery-workflow-rollover.md), with rendered Mermaid QA. The amendment links of ADR 0088, 0250 and 0251 and the registry change together at this ADR's final disposition (see the amendment table), not earlier.
- [AIR-952](https://trello.com/c/WT9qE01C) stays open for the RCA of the primary failure; [AIR-946](https://trello.com/c/HMHo39uc) for any overlapping classification fix.
