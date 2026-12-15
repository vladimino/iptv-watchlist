# ADR 0259: Catalog Enrichment recovers a dead or unstarted instance on the existing two-minute tick through a cheap, domain-owned addressed path

**Status:** Proposed  
**Original decision date:** not decided (Product Owner **concept direction** of 2026-12-16, Europe/Madrid; this record is the proposal that direction asked for)  
**Recorded at:** 2026-12-15 (UTC)  
**Approval source:** not documented (concept direction only: [Product Owner direction on PR 1606](https://github.com/vladimino/iptv-watchlist/pull/1606#issuecomment-7753018330); the final ADR-specific disposition is still owed through the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate))  
**Related work:** [AIR-814](https://trello.com/c/qW7SvUlp) (D6 catch-up; stays open until its own exit proof, which this ADR does not change); corrective implementation [PR 1606](https://github.com/vladimino/iptv-watchlist/pull/1606) (on HOLD, to be aligned after an Accepted disposition); precedent [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decision 6 (AIR-772)  
**Supersedes:** None. It **qualifies** [ADR 0174](0174-discovery-only-fast-recovery-cron.md) (the shared two-minute firing hosts domain-owned recovery paths, not Discovery alone, already qualified for the Producer by ADR 0238), [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) decisions 2 and 6 (the reconcile cron remains the safety net; a dead owner no longer waits for it) and does not change [ADR 0244](0244-universal-film-enrichment-and-catch-up.md) or [ADR 0247](0247-catalog-enrichment-episode-reporting.md).  
**Superseded by:** None

## Context

Confirmed on `main` (`src/catalog-enrichment-workflow.js`, `src/worker.js`, `wrangler.jsonc`):

1. **One launcher and one recovery clock.** The Catalog Enrichment instance chain is started by a causal `kick` (a writer committed new work) and recovered by `reconcile`, which the **15-minute** cron `11-59/15 * * * *` dispatches. ADR 0219 decision 2 point 7 calls that cron "a safety net and not the ordinary delay".
2. **A dead owner waits for the safety net.** When an instance ends without handing over (a platform `errored`, a lost handover creation, an eviction), the run record stays `running` with its last `at`. `kick` believes a `running` record while the drainer lease is live or `at` is younger than `OWNER_GRACE_MS` (120 s); with no new causal work nothing else looks at it until the next `:11/:26/:41/:56` firing, then runs the **full** runnable check. Six `errored` instances of 14 to 15 December were found `errored` with a raw D1 overload after their last successful step; the gaps between the end of an instance and the next work were 10 to 12 minutes in the measurements recorded on AIR-814. The cause of those failures is not claimed here; the recovery clock is the lever the owner chose.
3. **The accepted precedent.** ADR 0174 gave Discovery a second cron `1-59/2 * * * *`; ADR 0238 decision 6 added the Canonical Producer to the same firing as an **independent promise with its own catch**, reading addressed rows only, with mutually exclusive eligibility and the same CAS as every other path. The Enrichment cron dispatch in `src/worker.js` returns before the two-minute branch, so Enrichment does not take part today.
4. **What must not move.** Control and generation, the drainer lease, the run-record compare-and-swap, `attempt_gen`, the deterministic instance ids, fairness and budgets, episode sealing and the outbox are the existing authorities and fences. A tick must stay diagnostic only (ADR 0247, ADR 0254).

## Decision

### 1. Scope: the dispatch and recovery clock only

The existing `1-59/2 * * * *` firing additionally starts **`CatalogEnrichmentRunner.reconcileFast`** as an **independent promise with its own catch**, next to the unchanged Discovery path and the ADR 0238 Producer path. No new cron, Scheduled Task, flag, schema, store, framework or checkpoint protocol. What is generalized is the **boundary**: a domain may attach a cheap, domain-owned recovery path to the shared two-minute firing. Ownership and business recovery rules stay in the domain. **No automatic expansion** to any other scheduled job or external Task; each future participant needs its own ADR. Independent promises isolate exceptions only (ADR 0238 6.1): the combined invocation budget is measured (decision 6), not assumed.

### 2. The addressed path (reads in order, stop at the first "nothing to do")

1. `readControl`. Not `active`, or unreadable: **noop** (sealing at a stopped control stays with the periodic reconcile).
2. `readRunRecord`. Absent, malformed (parse failure), unreadable, `parked`, `retired`, or `running` younger than `OWNER_GRACE_MS` since `record.at`: **noop**. A parked instance sleeps by design and a retired record means "idle by the last proof"; their recovery stays with the causal `kick` and the periodic reconcile.
3. Only for a `running` record older than the grace: read the drainer lease row. A live lease (`lease_until` in the future): **noop** (a live owner is never taken over).
4. Only then, **one platform status read** of `record.instance` (the same binding `get`; no D1):
   | Instance status | Action |
   |---|---|
   | not found (the creation after a committed successor swap never happened, or an unknown create) | `create` the **same deterministic id** (idempotent; no new seq, no new CAS) |
   | terminal (`complete`, `errored`, `terminated`) | claim the next seq by the **existing** `casRunRecord` over the exact record text that was read, then create that deterministic id (the `kick` primitive) |
   | running, queued, waiting, paused, or unreadable | **noop** |

The path runs **no** `hasRunnable`/`idleProof`, no outbox delivery, no sealing, no `deliverOwed` and no signal, catch-up or due-Film scan. A created instance performs the full runnable check itself at its start and retires cheaply when nothing is runnable, so a dead-owner recovery costs at most one idle instance, and an unnecessary creation is bounded to one per dead record (the claim moves the record).

### 3. Races, unknown outcomes and fallbacks

- **Writers.** The fast tick, the periodic reconcile, a causal `kick`, a handover and a live instance all mutate the run record only by compare-and-swap on the stored text and create instances only by deterministic id. A loser sees a lost CAS or `attached` and does nothing; there is exactly one fenced writer, as in ADR 0238 6.4. The fast path never extends a lease, never writes a tick, never closes or restores a tick and never touches `attempt_gen`.
- **Unknown CAS outcome.** The claim is never repeated on a guess. After an unreadable readback the path ends; the next tick reads the record again: if the swap landed, the record names a `running` instance that the status read finds not found (create the same id) or terminal (claim the next seq); if it did not land, the old record is unchanged and the decision repeats from fresh reads. No blind mutation retry exists.
- **Control and generation.** The path acts only with a control read `active` in the same tick; the created instance revalidates control, generation and the lease itself before any write (ADR 0219 decision 2 point 6, ADR 0247). A pause or generation move between the read and the create only creates an instance that ends at its first control read.
- **Fallback.** Everything the fast path declines (absent or malformed record, parked, retired, unknown authority, unreadable status) stays with the unchanged causal `kick` and the periodic `reconcile`, which keeps its housekeeping: the full runnable check, outbox delivery and episode sealing. The periodic cron is **not** run more often.
- **Platform status.** An instance that failed stays `errored` in the platform: the corrective PR 1606 will keep logging the failing phase and keep the honest failure status instead of ending as `complete`.

### 4. Cost and idle behaviour (to be measured, not asserted)

The idle tick reads the control row and the run record (two D1 statements), plus the lease row for a `running` record past the grace, and makes a platform status call only for a candidate dead owner. **Zero idle writes.** Implementation must measure, with the metered environment on the real migrated schema, the **physical D1 statements and rows read** of an idle tick, of each eligible case and of an overlap with the periodic reconcile, the **combined** statements and subrequests of one two-minute firing across Discovery, the Producer and Enrichment, and the peak contention with the existing participants (the 14 to 15 December incidents were D1 overload). No arbitrary new cap is introduced; the result is evidence for the review.

### 5. Timing claim

The target is **the next ordinary two-minute tick after the domain's own recovery eligibility** (lease released or expired, and `now - record.at >= OWNER_GRACE_MS`), not a hard end-to-end SLA. Grace and lease remain binding. Cloudflare cron delivery is best effort; a skipped firing costs one more tick and the periodic reconcile remains the residual fallback. An illustrative envelope, not a promise: roughly the grace plus up to one tick instead of the grace plus up to one 15-minute period.

```mermaid
flowchart TD
  tick["Cron 1-59/2: one firing"] --> disc["Discovery recovery (unchanged)"]
  tick --> prod["Producer recovery (ADR 0238)"]
  tick --> fast["Enrichment reconcileFast<br/>independent promise, own catch"]
  fast --> ctl{"control active?"}
  ctl -- "no / unreadable" --> noop["noop"]
  ctl -- yes --> rec{"run record: running<br/>and older than grace?"}
  rec -- "no, parked, retired,<br/>absent, malformed" --> noop
  rec -- yes --> lease{"drainer lease live?"}
  lease -- yes --> noop
  lease -- no --> st{"platform status of record.instance"}
  st -- "not found" --> mk["create the same deterministic id"]
  st -- "terminal" --> cas["claim next seq by CAS, then create"]
  st -- "running / unreadable" --> noop
  periodic["Cron 11-59/15: full reconcile<br/>runnable check, outbox, sealing (unchanged)"] --> cas
```

### 6. Staging, documentation and acceptance

This ADR is **proposal only** and authorizes nothing. After an Accepted disposition, implementation is delivered separately from the ADR PR: PR 1606 is aligned to the accepted scope (diagnostic phase logging with the honest `errored` status, and the previously identified residual corrections) and the fast path is its own reviewed change. Required in that delivery: offline tests on the real migrated schema (idle, each eligible row, races with a causal `kick`, the periodic reconcile and live instances, unknown CAS outcome, not-found create, terminal claim, absent and malformed records, unknown authority, zero idle writes), the measurements of decision 4, the update of the [scheduling architecture](../architecture/scheduling-and-orchestration.md) diagram and text, the [Enrichment reference](../reference/domain/catalog-enrichment.md), the [producer runbook](../runbooks/catalog-enrichment-producer.md) and the [scheduled-task contract](../reference/scheduled-tasks.md), with rendered QA of every changed diagram. Natural acceptance is the next ordinary instances; no artificial overload.

**Not decided:** any production run, flag, schedule change, migration, lease reset, Scheduled Task or Access change; the D6 exit criteria; any change to fairness, budgets, episode semantics or the Producer and Discovery paths.

## Alternatives considered

- **Diagnostics only (PR 1606 as first delivered).** No change of recovery latency; the Product Owner chose to improve it. Retained as the failure-phase diagnostics inside the corrective PR.
- **A bounded in-process retry of read-only orchestration calls.** Covers read-phase failures only, was never attributed to the observed failures and introduces a retry parameter the contracts do not define. Not selected; may be reassessed on a real attributable failure.
- **Hold-and-continue with cached Workflow steps.** Needs a second checkpoint protocol and was found to diverge on replay in review. Rejected.
- **Running the full Enrichment reconcile on the two-minute cron.** About 7.5 times the runnable-check, outbox and sealing work, contrary to the direction. Rejected.
- **A new cron or an external Scheduled Task.** Rejected by the direction (one clock, no new Task).

## Consequences

- A dead or unstarted Enrichment instance is recovered about one ordinary tick after its own eligibility instead of at the next 15-minute firing, with no extra schedule entry.
- Idle cost is two to three D1 reads per tick and no writes; a candidate dead owner adds one platform status call. A fourth domain on the shared tick raises the combined invocation cost, which is why the measurement is a precondition of acceptance.
- A second consumer of the shared firing makes the "domain-owned path, shared clock" pattern a rule, not an accident; the explicit no-automatic-expansion clause keeps it bounded.
- Operations read the existing cron list; nothing new to configure.

## Recovery and migration boundary

Code-only and reversible by reverting the pull request; no data, schema or schedule is introduced, and a revert restores the 15-minute recovery. Nothing here authorizes a production operation; this ADR, once Accepted, authorizes only the implementation, tests, documentation and routine delivery of its scope.

## Evidence

- **Original decision:** [Product Owner concept direction](https://github.com/vladimino/iptv-watchlist/pull/1606#issuecomment-7753018330) (PR 1606); the Controller's proposal and the recovery-envelope report on the same PR.
- **Implementation:** none (proposal).
- **Dated verification:** not recorded. The 10 to 12 minute gaps and the six `errored` instances are AIR-814 card measurements; the cron expressions are read from `wrangler.jsonc` and `src/worker.js` on `main`.
- **Uncertainty:** which orchestration call failed in production is unproven; the cost of the added firing share is not measured; whether a Workflow `status()` call is cheap enough per candidate is to be measured.

## Follow-ups

Corrective implementation on [AIR-814](https://trello.com/c/qW7SvUlp) after the ADR-specific disposition; documentation updates listed in decision 6.
