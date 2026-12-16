# ADR 0261: Interrupted Discovery recovery is admitted by atomic lease takeover and pinned, coherent D1 facts, not by a veto on a foreign unfinished status

**Status:** Proposed  
**Original decision date:** unknown (direction recorded 2026-12-16, not yet an accepted ADR)  
**Recorded at:** 2026-12-16, design pinned to `main` `dd79b61`  
**Approval source:** not documented. Direction only: [owner direction approving concept D on AIR-952](https://trello.com/c/WT9qE01C#comment-6b224b03112cfa5768eb6c7e), after the [independent Concept Review](https://trello.com/c/WT9qE01C#comment-6b22427b195ef8b58f2abebf). This is not a final Accepted ADR and not a production GO; final acceptance needs the independent design review of this PR and a recorded owner decision.  
**Related work:** [AIR-952](https://trello.com/c/WT9qE01C); [AIR-880](https://trello.com/c/F525Ultr) and [AIR-881](https://trello.com/c/blyeiGNq) (the earlier recovery records); [AIR-946](https://trello.com/c/HMHo39uc) (overlapping failure-classification work, coordinated, not a dependency)  
**Supersedes:** None as a whole. If Accepted, it amends one clause of [ADR 0250](0250-interrupted-recovery-prior-settled-proof-and-held-reevaluation.md) decision 1 and the equivalent refusal in [ADR 0251](0251-first-generation-interrupted-recovery-proof.md) decision 1.4 (see "What changes and what is kept").  
**Superseded by:** None

## Context

On 15 December 2026 the Discovery series of programme run `e99e4faa…` stopped `paused`/`interrupted` (hop `ec4c5987…`) and the Workflow recovery held it with `owner_investigation`. The recovery gate refused with `status_other_hop`: the stored `discovery_status` is a `cheap_pass` status **without `finishedAt`** written by an earlier hop `415111c6…` of the **same** generation. ADR 0250 accepts a foreign status only when it is finished; an unfinished foreign status is refused as "that hop may have died after its status write with its own commit sequence in flight". The refusal is permanent: the same shape recurs on every later pass, so the series stays held until the next generation. The primary resource failure behind the deaths is a separate, still-open RCA ([evidence](../evidence/discovery/air-952-discovery-resource-failure-2026-12-15.md)); this ADR neither depends on it nor addresses it.

The refusal is stronger than the writers need. Reading the writer paths (`src/discovery.js`, `src/discovery-authority.js`, `src/canonical-discovery-admission-producer.js`) shows that safety does not come from the foreign status being finished:

- Every Discovery D1 writer that matters is fenced by the resolver lease and the authority `generation` in the same batch (`fence()`: a generation compare-and-swap plus `EXISTS` of the exact `lease_id` that is unexpired). A takeover is one `UPDATE` of the single `discovery_lease` row; D1 serializes it, so once a successor holds a lease the previous owner's lease id fails every fenced batch atomically. Expiry alone is not proof; the exact acquired successor lease is.
- Decisions are written by observation key with a previous-hash compare-and-swap and readback (`writeDecisionDelta`); admissions by `ON CONFLICT(film_id)` with a count fence and readback (`upsertAdmissions`); replay slots by guarded, idempotent `INSERT`; binding is set-based; settlement is a receipt-revision compare-and-swap. A repeat after a dead hop reads committed rows back and does not duplicate facts.
- Film creation is not under the Discovery lease: `CanonicalDiscoveryAdmission.admitDiscoveryFilms` goes through the canonical gate with ADR 0119 receipts keyed by a stable request id (source event plus digest), and the unified coordinator (ADR 0256: a verified, eligible TMDB movie is sufficient to admit a Film; source-bound current-source witness and operation-key receipt) is idempotent by construction. Sweep and localization obligations are derivable by SQL.
- A foreign **unfinished** status of the *same* generation therefore carries no information about commit state that the lease, the generation pin, the pointer pin and the revision compare-and-swaps do not already carry.

## Decision

Concept D, as directed by the owner: **a foreign unfinished status in the same generation is not an independent veto and not an independent proof.** Safe recovery is decided by (a) atomic lease takeover, (b) one coherent D1 snapshot, (c) generation, pointer, owner and revision pins in the same fenced write, (d) compare-and-swap and idempotency of the writers, and (e) authoritative readback. Nothing in this decision adds a delay, queue, scheduler, cap, flag, schema, store, executor mode or manual operation.

### What changes and what is kept

| Provision | Change |
| --- | --- |
| ADR 0250 decision 1 (the proof needs the status to be *finished*, "an unfinished, newer, malformed or unattributed foreign status is refused") | **Changed only for the clause "unfinished foreign status of the same generation".** That shape is no longer a refusal. A newer, malformed, unattributed, unparseable or other-generation status stays refused. |
| ADR 0251 decision 1.4 (`status settled`, "an unfinished foreign status refuses as it does today") | **Changed in the same way** for the prior-generation shape only where the status names `C` itself; a status naming an earlier generation `P` is still evaluated by ADR 0251 and still has to be finished. |
| ADR 0250 decision 2 (orphan-resume safety contract) | **Kept and promoted** to the sole safety argument, now stated against the pins below. |
| ADR 0250 decision 3 and ADR 0251 decisions 2–3 (held re-evaluation, coherent snapshot, admission contexts), decision 4 (atomic pins) | **Kept.** Pins and the late veto become mandatory for every recovery proof, not only `prior_generation_settled` (today `discovery.js` applies them only when `proof === 'prior_generation_settled'`). |
| ADR 0235 / 0088 (HTTP stop; Workflow-only recovery; four attempts, 1/5/15/60-minute backoff, quarantine as `recovery_exhausted`) | **Kept unchanged.** EPG priority, HTTP stop, generation and authority boundaries unchanged. |
| ADR 0256 Film admission contract, Discovery decision/admission/slot/binding writers, the Film contract | **Unchanged.** No Film contract change and no general recovery store. |

### 1. One evidence predicate, admission contexts keep their own conditions

The predicate remains a pure function of one recovery-proof snapshot (`readRecoveryProofSnapshot`, a single D1 `batch`) and gains one shape, `same_generation_unfinished` (working name; the final code name is an implementation detail): the status names `C`, a hop different from the interrupted record's, is well-formed (parseable `startedAt`, programme run equal to the record's, no `finishedAt`, `checkpoint` of the existing vocabulary) and its row identities agree with its payload. All other facts of ADR 0251 decision 1 apply unchanged (authority D1 `ready`/`open`, transfer idle or committed, pointer equals `C`, status and checkpoint rows agree, continuation `paused`/`interrupted` for `C`, Workflow record names `C`, budget at least one, no future backoff, EPG `complete`). The admission contexts of ADR 0251 decision 3 (`held`, `reconcile`, `gate`, `advance_pre`, `advance_post`, `report`) keep their caller-identity, Workflow-record, lease and continuation conditions; the evidence is never a property of the context. A same-hop finished status is not a refusal: it routes to the existing reconcile/finished branch (the hop completed; there is nothing to recover).

### 2. Atomic pinned writes and late veto for every proof

Every write that acts on an eligible verdict carries the evaluated facts as conditions of the same fenced batch: the discovery `generation`, the exact acquired lease (`lease_id` equal and unexpired; **expiry of the earlier lease is only the precondition for takeover, the exact successor lease is the pin**), the published pointer run and generation, the owner identity, the continuation revision, the status and checkpoint identity (hop, programme run, payload hash) as read, and the existing window and priority guards. The external vetoes (`recoveryLateVeto`: sync stage, programme and source run, diagnostics ring) are re-read immediately before the write; a positively observed claim on the checkpoint vetoes, absence is not evidence.

### 3. Drift is a retry; evidence refusal is the only hold

Stale or drifted state at a pin (`write_conflict`, `record_changed`, a live foreign lease at commit, a new generation, a moved continuation or status) is a transient outcome: the lease is released, the pass takes the existing busy outcome, **no attempt is spent and no hold is installed**, and the next pass re-evaluates from a fresh snapshot. A live lease or a different generation is refused for that pass and never overridden. Only an evidence refusal produces a hold.

### 4. Fail closed

Malformed, unknown, unattributed, contradictory or missing evidence refuses with a fixed-vocabulary cause: unparseable payloads, status/checkpoint disagreement, identity disagreement with row columns, a status of a later or foreign generation, unknown transfer or authority state (`loading` included), unreadable ring, and a score or transfer write that has not committed (`discovery_incomplete`, `loading`). An unknown commit outcome (a write whose result was not observed) is resolved only by authoritative readback of the same keys, never by assumption.

### 5. Idempotency and obligations on the actual paths

A recovery hop re-enters the ordinary chunk; the following must hold on the actual D1 paths and are the test plan below:

- **Decisions / history / admissions / slots / binding:** no duplicate durable facts or events; `identity_conflict` and `landed` readback unchanged; replay slots `present`, not duplicated.
- **Unified Film Admission (ADR 0256):** the current-source witness and the operation-key receipt make a repeated `admitDiscoveryFilms` after an interruption produce one Film, one trusted claim, one receipt; no Letterboxd state is invented.
- **Localization / sweep:** the localization cursor advances by compare-and-swap and the obligation is derivable from the admission rows, so a lost cursor write re-derives, a repeated one is a no-op; no obligation is lost.
- **Checkpoint and continuation:** `saveOwnedContinuation` (etag/hop compare-and-swap) and `writeStatus` (lease-fenced) are re-run safely; the successor resumes from the last summarized cursor (lost work, not a lost cursor).
- **Concurrent old owner:** a still-running old hop after takeover fails every fenced batch with its old lease id; nothing it writes after takeover can commit.

### 6. Bounded recovery is unchanged

Four attempts, 1/5/15/60-minute backoff, `recovery_exhausted` quarantine, EPG priority, the HTTP stop and generation/authority boundaries stand. A deterministic poison chunk still dies visibly and quarantines.

```mermaid
flowchart TD
    snap["One coherent D1 snapshot"] --> ev{"Evidence predicate"}
    ev -->|"missing, malformed, unknown or contradictory"| hold["Refuse with cause: hold"]
    ev -->|"eligible, including a same-generation unfinished foreign status"| take["Atomic lease takeover"]
    take --> pin["Pinned fenced write: generation, exact lease, pointer, owner, revision"]
    pin -->|"pin failed or state drifted"| retry["Release lease: busy, no attempt, no hold"]
    pin -->|"committed"| chunk["Ordinary idempotent chunk"]
    chunk --> rb["Authoritative readback on unknown commit"]
```

## Alternatives considered

Discussed on AIR-952 in the Concept Brief and Concept Review; only the Controller's concept D is selected.

- **A (keep the refusal).** Leaves the generation held and the shape recurs on every new generation that dies after its first status write. Not selected.
- **B′ (a larger 450 s budget for the recovery chunk).** Rejected in the Concept Review: it changes the resource envelope instead of the proof and would not clear the permanent refusal. Not selected.
- **C.** Not selected by the owner.
- **A synthetic status, a marker or a general recovery store.** More durable state for no stronger guarantee than the lease, generation and pointer pins. Not selected.

## Consequences

A same-generation death after a `cheap_pass` status write resumes through the existing attempts instead of holding until the next generation. The cost is one more evidence shape and mandatory pins on every recovery write (the pins already exist for `prior_generation_settled`). The risk is that the argument depends on the idempotency of the writers; the test plan makes that a tested property. The ADR does not heal the primary resource failure, which stays INCONCLUSIVE.

## Recovery and migration boundary

Code-only if Accepted: no schema, marker, flag, scheduled task, data or migration change. A code revert restores the refusal and does not undo a chunk that ran under this decision (its writes are ordinary idempotent chunk writes). This record authorizes no production operation. No manual chunk, retry, lease or budget reset, rollover, flag, Task or state edit is authorized; any live recovery of the 15 December series would be the natural, unmodified Workflow path after the implementing delivery, with its own fresh-pin check.

## Evidence

- **Original decision:** [owner direction on AIR-952](https://trello.com/c/WT9qE01C#comment-6b224b03112cfa5768eb6c7e); [Concept Review](https://trello.com/c/WT9qE01C#comment-6b22427b195ef8b58f2abebf).
- **Implementation:** none; this record is design only.
- **Dated verification:** [AIR-952 RCA evidence, 15 December 2026](../evidence/discovery/air-952-discovery-resource-failure-2026-12-15.md); code read at `main` `dd79b61`.
- **Uncertainty:** the primary resource failure (D1 overload versus a per-invocation budget) is not established; the canonical-admission internals were read for idempotency by their contract, not line by line, and one offline test (below) closes that; whether the foreign unfinished status ever hides a partially committed multi-statement transfer beyond the writers listed is to be checked by the writer-inventory test.

## Test plan (offline, actual D1 paths on the SQLite stand-in over the migration chain)

1. A foreign unfinished `cheap_pass` status of the same generation plus an interrupted continuation: held re-evaluation, successor, takeover, pinned opening, and a settled chunk; no duplicate decisions, history, admissions, slots or Film/receipt rows.
2. Two interrupted hops in a row; resource failure after partly landed writes; checkpoint write failure; lease renewal failure; unknown commit with readback.
3. Concurrent old owner after takeover: every write with the old lease id fails; no fact lands.
4. Repeat `admitDiscoveryFilms` after interruption: one Film, one trusted claim, one receipt; localization cursor loss and repeat: obligation preserved, no double apply.
5. Refusals: live lease, new generation, moved pointer, malformed or later-generation status, status/checkpoint disagreement, `loading` transfer, unreadable ring, quarantine.
6. Writer inventory: every writer of the pinned records advances the pinned counter; repeated failure ends in quarantine; useful progress and resource headroom after recovery.
7. The same cases run for the legacy proofs to show their behaviour is byte for byte unchanged.

## Follow-ups

- Independent design review and final owner decision on this ADR **before merge** and before any recovery implementation.
- The implementing delivery updates the Discovery reference contracts, the architecture diagram of [Discovery and resolution](../architecture/discovery-and-resolution.md), and the [rollover runbook](../runbooks/discovery-workflow-rollover.md) with rendered Mermaid QA.
- [AIR-952](https://trello.com/c/WT9qE01C) stays open for the RCA of the primary failure; [AIR-946](https://trello.com/c/HMHo39uc) for any overlapping classification fix.
