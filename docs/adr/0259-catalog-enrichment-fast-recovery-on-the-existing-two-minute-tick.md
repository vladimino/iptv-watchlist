# ADR 0259: Catalog Enrichment recovers a dead or unstarted instance on the existing two-minute tick through a cheap, domain-owned addressed path

**Status:** Accepted  
**Original decision date:** 2026-12-16 (Europe/Madrid; concept direction of the same day preceded it)  
**Recorded at:** 2026-12-16 (accepted after the independent design review PASS on `0e14d7d`)  
**Amended:** 2026-12-20 (Europe/Madrid). Qualification of decision 2 and 4: a **dead parked** owner is eligible on the same fast path as a dead running owner; a `hold_park` / `hold_resume` storage failure ends the instance without waiting; leftover `started` ticks are not rewritten ([ADR 0247](0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md)). Retired records, live parked waits, the dueFilms window and concurrency are unchanged. Approval source for the qualification: Product Owner GO 20 December 2026, 10:53 Europe/Madrid on [AIR-814](https://trello.com/c/qW7SvUlp) (this stream; not the AIR-903 GET 503 work).  
**Approval source:** [Product Owner final disposition, ADR 0259 Accepted, 16 December 2026 (explicit «принимаю» to the Controller's recommendation), recorded on PR 1626](https://github.com/vladimino/iptv-watchlist/pull/1626#issuecomment-7753320313) for reviewed HEAD `0e14d7d` after the [independent design PASS](https://github.com/vladimino/iptv-watchlist/pull/1626#pullrequestreview-6362092787). Selected design: the shared existing two-minute firing with an independent, cheap, domain-owned Catalog Enrichment fast path and atomic D1 claim and lease admission, keeping the 15-minute housekeeping, the event-driven wake, the domain fences and honest failure diagnostics. Acceptance authorizes implementation, tests, documentation and routine delivery of this scope after review and exact-head CI; it authorizes no production run, migration, lease reset, flag, schedule, Task or Access operation, and the D6 exit is unchanged.  
**Related work:** [AIR-814](https://trello.com/c/qW7SvUlp) (D6 catch-up; stays open until its own exit proof, which this ADR does not change); corrective implementation [PR 1606](https://github.com/vladimino/iptv-watchlist/pull/1606) (on HOLD, to be aligned after an Accepted disposition); precedent [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decision 6 (AIR-772)  
**Supersedes:** None. It **qualifies** [ADR 0174](0174-discovery-only-fast-recovery-cron.md) (the shared two-minute firing hosts domain-owned recovery paths, not Discovery alone, already qualified for the Producer by ADR 0238), [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) decisions 2 and 6 (the reconcile cron remains the safety net; a dead owner no longer waits for it) and does not change [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) or [ADR 0247](0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md).  
**Superseded by:** None  
**Qualified by:** [ADR 0299](0299-owner-started-person-search-parity-pass-on-the-two-minute-tick.md) (Accepted 2026-12-25): the shared two-minute firing also takes one portion of an owner-started Person search parity pass as its own promise; the rules of this record are unchanged.

## Context

Confirmed on `main` (`src/catalog-enrichment-workflow.js`, `src/worker.js`, `wrangler.jsonc`):

1. **One launcher and one recovery clock.** The Catalog Enrichment instance chain is started by a causal `kick` (a writer committed new work) and recovered by `reconcile`, which the **15-minute** cron `11-59/15 * * * *` dispatches. ADR 0219 decision 2 point 7 calls that cron "a safety net and not the ordinary delay".
2. **A dead owner waits for the safety net.** When an instance ends without handing over (a platform `errored`, a lost handover creation, an eviction), the run record stays `running` with its last `at`. `kick` believes a `running` record while the drainer lease is live or `at` is younger than `OWNER_GRACE_MS` (120 s); with no new causal work nothing else looks at it until the next `:11/:26/:41/:56` firing, then runs the **full** runnable check. Six `errored` instances of 14 to 15 December were found `errored` with a raw D1 overload after their last successful step; the gaps between the end of an instance and the next work were 10 to 12 minutes in the measurements recorded on AIR-814. The cause of those failures is not claimed here; the recovery clock is the lever the owner chose.
3. **The accepted precedent.** ADR 0174 gave Discovery a second cron `1-59/2 * * * *`; ADR 0238 decision 6 added the Canonical Producer to the same firing as an **independent promise with its own catch**, reading addressed rows only, with mutually exclusive eligibility and the same CAS as every other path. The Enrichment cron dispatch in `src/worker.js` returns before the two-minute branch, so Enrichment does not take part today.
4. **What must not move.** Control and generation, the drainer lease, the run-record compare-and-swap, `attempt_gen`, the deterministic instance ids, fairness and budgets, episode sealing and the outbox are the existing authorities and fences. A tick must stay diagnostic only (ADR 0247, ADR 0254).

## Decision

### 1. Scope: the dispatch and recovery clock only

The existing `1-59/2 * * * *` firing additionally starts **`CatalogEnrichmentRunner.reconcileFast`** as an **independent promise with its own catch**, next to the unchanged Discovery path and the ADR 0238 Producer path. No new cron, Scheduled Task, flag, schema, store, framework or checkpoint protocol. What is generalized is the **boundary**: a domain may attach a cheap, domain-owned recovery path to the shared two-minute firing. Ownership and business recovery rules stay in the domain. **No automatic expansion** to any other scheduled job or external Task; a new participant is added by the existing material-change rule, not by this ADR. Independent promises isolate exceptions only (ADR 0238 6.1): the combined invocation budget is measured (decision 6), not assumed.

### 2. The addressed path (reads in order; the first "nothing to do" ends it, and every outcome is typed)

The decision clock is the real execution time (`Date.now()`) taken **after** the reads, never `controller.scheduledTime` (ADR 0238 decision 5).

1. `readControl`. Not `active`: **held** (sealing at a stopped control stays with the periodic reconcile). Unreadable: **refused (unknown authority)**, never a healthy idle.
2. The run record, **validated, not normalized**. `readRunRecord` turns malformed JSON into a `retired` default and coerces fields, so the fast path uses a strict reading of the stored text: it parses, `phase` is `running` **or `parked`**, `successor` is null, `seq` is an integer of at least 1, `instance` equals the deterministic `instanceId(seq)`, and `at` is a finite timestamp. Absent record, `retired`, or a named owner younger than `OWNER_GRACE_MS` since `at`: **held** (a live parked wait is held later by `platform_live`; a retired record keeps the causal `kick` and the periodic reconcile, so an idle producer does not spin a new instance every two minutes). Any other shape (malformed, unsupported phase or successor, invalid identity or timestamp) or an unreadable record: **refused (unknown)**, logged, no write.
3. Only for a validated named-owner record (`running` or `parked`) past the grace: read the drainer lease row. A live lease: **held**. A lease that cannot be read, or whose `lease_until` is malformed, is **unknown, not a dead owner**: **refused**. Only a row that is absent, released or expired is a known absence.
4. Only then, **one platform status read** of `record.instance`, classified positively:
   | Platform answer | Class | Action |
   |---|---|---|
   | the binding's definite not-found answer for that id (pinned by a test against the binding's real error shape) | not found | eligible |
   | `complete`, `errored`, `terminated` | terminal | eligible |
   | `queued`, `running`, `paused`, `waiting`, `waitingForPause` | live | **held** |
   | any other value, an unknown status, a generic failure or a timeout | unknown | **refused**, fail closed |

   An eligible record is recovered by the **one guarded claim every successor path uses**: the next seq by `casRunRecord` over the exact record text that was read, carrying the record's occurrence cursor (`occAfter`) forward exactly as a handover does, then `create` of that deterministic id. There is **no special same-id recreation**: a never-created instance is abandoned by the claim (its seq is burnt), so a stale observation can only lose the CAS.

Bounded typed result, also logged as one `catalog_enrichment_fast_tick` line: `idle` (nothing owed), `held` (live owner, grace, live parked wait via `platform_live`, retired, paused control), `refused` (unknown authority, malformed or unreadable record or lease, unknown status: **an outage is never reported as a healthy idle**), `recovered` (claimed and created or attached), `uncertain` (CAS or create outcome unknown), plus two timing facts that are never fabricated: `graceAgeMs` (decision time minus the grace expiry of `record.at`, a grace-relative age and not time since full eligibility) and `eligibleToCreateMs` only when the eligibility instant is actually known (the lease expiry is recorded, the status transition is not), otherwise null; unknown history stays unknown. A `refused` or `uncertain` tick is an incident signal, not a silent noop.

The path runs no `hasRunnable`/`idleProof`, no outbox delivery, no sealing and no signal, catch-up or due-Film scan, and the dispatcher itself writes nothing unless it claims. **The admitted instance is not a cheap read-only proof:** it starts a normal drain (the version witness, the drainer lease, `attempt_gen`, a tick row, the runnable pick), and retires after one idle round when nothing is runnable. That work is real and is measured separately from the dispatch cost (decision 4).

### 3. The authorization boundary of a successor, common to every path

The run record says **whom to wake**; the **drainer lease** and the control generation stay the authority to **write** (ADR 0219 decision 2). The guarantee is therefore **one fenced writer, not one platform instance**: two instances may briefly exist (a delayed or lost create, a slow owner past its grace); at most one holds the lease, and every other ends without a write.

- **Claim.** Fast, `kick`, the periodic reconcile and a handover all claim by `casRunRecord` over the exact stored text; a stale observation loses the CAS. A claim followed by a lost, delayed or unknown create leaves a record that names a `running` instance with no lease, which the next tick reads again by the same rules (the status read then classifies it).
- **Atomic admission, not a pre-read.** A read followed by a later lease or claim statement is a time-of-check/time-of-use race (an old instance that read its own record, is suspended, and then acquires the lease after a successor claim; or a recovery that read a free lease and loses to the old instance's acquire before its CAS). The two mutations are therefore serialized **by the conditions of the statements themselves**, using the existing single-statement D1 primitives (each statement evaluates its predicate and writes atomically); no new column, store, checkpoint protocol, global lock or extra polling:
  - **Recovery and takeover claim** (fast tick, and `kick`/reconcile when they take over a `running` record whose owner is not live): one conditional `UPDATE` of the run record that reasserts, in the same statement as the write, the exact stored text read (the existing compare), **no live lease** (`lease_id` absent or `lease_until` not after the decision time) and the **applicable control** (`active` at the generation read).
  - **Workflow lease acquisition** (`acquireLease`, both the legacy and the `attempt_gen` statements, both the INSERT and the conflict-UPDATE paths): the statement additionally asserts that the run record **names the calling instance** (`$.instance` or `$.successor` equals it) and that the control is `active` at the generation the drain read at its start (consistent with the existing write fencing). A mismatch acquires nothing, issues no write and ends the instance as `superseded` (a moved generation ends as `generation_moved`).
  - **Commit orders.** Lease first: the claim sees a live lease and loses. Claim first: the old instance's acquire sees a record that names another instance and acquires nothing. A lost response is resolved by the existing readback (`lease_id`), never by repeating a claim. Equivalent provably atomic admission is acceptable; the exact form is for implementation review.
  - **Absent or unknown record.** For Workflow admission an **absent** record row names no other owner and admits (nothing to protect; `kick` always writes the record before it creates an instance, so this only covers offline and legacy runs); a record that **exists** but is malformed, unreadable or names no instance (a `retired` record) **refuses**, fail closed.
  - **Non-Workflow callers are untouched.** The only production caller of the Enrichment `acquireLease` is the drain started by the Workflow; the offline harness and tests call `drain` without an owner instance and keep today's lease semantics (the owner assertion is an opt-in parameter the Workflow passes). The live-lease handover, park and wake paths are unchanged: the owner's own handover swap and `settle` do not require a free lease, and no live work is ever taken over.
- **Pause and resume.** An instance created before a pause that resumes after it sees an `active` control with a newer generation. That is a legitimate instance of the new generation only if the record still names it; otherwise the lease statement refuses it (a moved generation ends it as `generation_moved`). The statement that a stale instance "ends at its first control read" is withdrawn.
- **Occurrence cursor.** The fast claim carries `occAfter`; `kick`'s existing claim is unchanged by this ADR.
- **Minimum implementation prerequisites and order.** (1) PR 1606 aligned: the atomic admission above (it must establish it **before the fast path ships**), the ownership-checked handover, phase-logged failures with the honest platform `errored` status and the previously identified corrections, with offline tests; (2) only then the fast path, as a separate change that does not rely on any fix that is not already delivered and tested. Required offline interleavings: a concurrent claim of the next seq while the fast tick holds a stale read; a delayed create after supersession; pause and resume; an old instance suspended **between its record read and its lease statement** and the converse (a recovery's free-lease read followed by the old instance's acquire before the claim), each commit order exercised with an **actual barrier between the read and the mutation**; a lost response on the claim and on the lease; an unknown CAS; an unknown create; a lost create followed by the next tick; the absent and unknown record cases and a non-Workflow caller.

### 4. Races, fallbacks and cost

- **Writers and fallback.** The fast tick never extends a lease, writes a tick, closes or restores a tick or touches `attempt_gen`. A leftover `started` tick stays `started` with unknown totals ([ADR 0247](0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md)); recovery creates the next instance instead of guessing a close. Everything it declines (absent, malformed, unknown, retired, a live parked wait, paused control) stays with the unchanged causal `kick` and the periodic reconcile, which keeps the full runnable check, outbox delivery and episode sealing and is **not** run more often. An instance that failed keeps the platform `errored` status.
- **Latency claim.** An eligible **named owner** (`running` or `parked`) whose platform status is terminal is recovered earlier. A live parked wait (`waiting` / `paused` / …) stays held. A retired record with work, an absent or malformed record and an unknown authority keep the existing fallback and its latency.
- **Cost.** The idle dispatcher issues about two or three logical D1 reads and, for an eligible candidate only, one platform status call; these are logical operations, **not a measured physical cost**. Implementation measures, with the metered environment on the real migrated schema: the physical statements and rows read of an idle tick, of each eligible case and of an overlap with the periodic reconcile; the **combined** statements and subrequests of one two-minute firing across Discovery, the Producer and Enrichment, with **simultaneous eligible participants**; the dispatch cost **separately from the work of a newly admitted instance**; and the contention at the peak (the 14 to 15 December incidents were D1 overload). The measured headroom is the evidence; no throughput cap is invented.

### 5. Timing claim

The target is **the next ordinary two-minute tick after the domain's own eligibility** (the lease released or expired and `now - record.at >= OWNER_GRACE_MS`) for an eligible named-owner record (`running` or dead `parked`), not a hard end-to-end SLA. Grace and lease remain binding. Cloudflare cron delivery is best effort; the periodic reconcile remains the residual fallback for retired, absent, malformed and unknown cases.

```mermaid
flowchart TD
  tick["Cron 1-59/2: one firing"] --> disc["Discovery recovery (unchanged)"]
  tick --> prod["Producer recovery (ADR 0238)"]
  tick --> fast["Enrichment reconcileFast<br/>independent promise, own catch"]
  fast --> ctl{"control active?"}
  ctl -- "no" --> held["held"]
  ctl -- "unreadable" --> refused["refused (logged)"]
  ctl -- yes --> rec{"run record valid running or parked,<br/>older than grace?"}
  rec -- "absent, retired,<br/>younger than grace" --> held
  rec -- "malformed or unreadable" --> refused
  rec -- yes --> lease{"drainer lease known absent<br/>or expired?"}
  lease -- "live" --> held
  lease -- "unreadable or malformed" --> refused
  lease -- yes --> st{"platform status of record.instance"}
  st -- "not found or terminal" --> cas["claim next seq by CAS<br/>(carries occAfter), then create"]
  st -- "live" --> held
  st -- "unknown" --> refused
  cas --> gate["new instance: lease statement asserts<br/>the record names it, else superseded"]
  periodic["Cron 11-59/15: full reconcile<br/>runnable check, outbox, sealing (unchanged)"] --> cas
```

### 6. Staging, documentation and acceptance

This ADR, now Accepted, authorizes implementation and routine delivery of its scope only (see the approval source); implementation is delivered separately from the ADR PR: PR 1606 is aligned to the accepted scope (diagnostic phase logging with the honest `errored` status, and the previously identified residual corrections) and the fast path is its own reviewed change. Required in that delivery: offline tests on the real migrated schema (idle, each eligible row, races with a causal `kick`, the periodic reconcile and live instances, unknown CAS outcome, not-found claim, terminal claim, absent and malformed records, unknown authority, zero idle writes), the measurements of decision 4, the update of the [scheduling architecture](../architecture/scheduling-and-orchestration.md) diagram and text, the [Enrichment reference](../reference/domain/catalog-enrichment.md), the [producer runbook](../runbooks/catalog-enrichment-producer.md) and the [scheduled-task contract](../reference/scheduled-tasks.md), with rendered QA of every changed diagram. Natural acceptance is the next ordinary instances; no artificial overload.

**Not decided:** any production run, flag, schedule change, migration, lease reset, Scheduled Task or Access change; the D6 exit criteria; any change to fairness, budgets, episode semantics or the Producer and Discovery paths.

## Alternatives considered

- **Diagnostics only (PR 1606 as first delivered).** No change of recovery latency; the Product Owner chose to improve it. Retained as the failure-phase diagnostics inside the corrective PR.
- **A bounded in-process retry of read-only orchestration calls.** Covers read-phase failures only, was never attributed to the observed failures and introduces a retry parameter the contracts do not define. Not selected; may be reassessed on a real attributable failure.
- **Hold-and-continue with cached Workflow steps.** Needs a second checkpoint protocol and was found to diverge on replay in review. Rejected.
- **Running the full Enrichment reconcile on the two-minute cron.** About 7.5 times the runnable-check, outbox and sealing work, contrary to the direction. Rejected.
- **A new cron or an external Scheduled Task.** Rejected by the direction (one clock, no new Task).
- **Wait after a failed `hold_park` (original best-effort).** Production still lost the instance; the leftover `started` tick and a `parked` or `running` record then waited for the 15-minute reconcile. Rejected by the 20 December 2026 GO: the instance ends without waiting, and `reconcileFast` recovers the dead owner. Leftover ticks stay `started` (ADR 0247).
- **Retired+runnable on the two-minute tick.** Would resume after a kick that retired a failed create, but would also admit a new instance every two minutes while the producer is idle. Not selected; `retired` stays with the periodic reconcile and causal `kick`.

## Consequences

- A dead or unstarted Enrichment instance behind an **eligible named-owner record** (`running`, or `parked` whose platform status is terminal) is recovered about one ordinary tick after its own eligibility instead of at the next 15-minute firing, with no extra schedule entry; a live parked wait, a retired record, an absent or malformed record and an unknown authority keep the existing fallback and latency. A `hold_park` storage failure ends the instance without waiting; the leftover `started` tick is not rewritten.
- Idle dispatch cost is an estimated two to three logical D1 reads per tick, no dispatcher writes and one platform status call only for an eligible candidate; the admitted instance's own drain work (lease, tick row, version witness) is additional and measured separately. The combined cost of the shared firing with a third participant is a precondition of acceptance.
- The shared firing gains a **third participant** after Discovery and the Producer. The "domain-owned path, shared clock" pattern stays bounded by the existing material-change rule (a new participant that changes a contract goes through the ordinary ADR process); no unconditional gate is added for every future participant.
- Operations read the existing cron list; nothing new to configure.

## Recovery and migration boundary

Code-only and reversible by reverting the pull request; no data, schema or schedule is introduced, and a revert restores the 15-minute recovery. Nothing here authorizes a production operation; this ADR, once Accepted, authorizes only the implementation, tests, documentation and routine delivery of its scope.

## Evidence

- **Original decision:** [Product Owner concept direction](https://github.com/vladimino/iptv-watchlist/pull/1606#issuecomment-7753018330) (PR 1606); the Controller's proposal and the recovery-envelope report on the same PR.
- **Implementation:** not yet delivered; sequence: PR 1606 (atomic admission and diagnostic prerequisite), then the fast-path change with metered combined resource evidence and compatibility with remaining pre-fix instances.
- **Dated verification:** not recorded. The 10 to 12 minute gaps and the six `errored` instances are AIR-814 card measurements; the cron expressions are read from `wrangler.jsonc` and `src/worker.js` on `main`.
- **Uncertainty:** which orchestration call failed in production is unproven; the cost of the added firing share is not measured; whether a Workflow `status()` call is cheap enough per candidate, and the binding's exact not-found shape, are to be measured and pinned by tests.

## Follow-ups

Corrective implementation on [AIR-814](https://trello.com/c/qW7SvUlp): PR 1606 first, then the fast-path change; documentation updates listed in decision 6; natural recovery verification afterwards.
