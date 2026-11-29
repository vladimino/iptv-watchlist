# ADR 0232: A new Watchlist membership wakes the existing Discovery owner for that generation

**Status:** Proposed
**Original decision date:** 2026-11-29
**Recorded at:** 2026-11-29
**Approval source:** Concept B was approved by the Product Owner on [AIR-697](https://trello.com/c/hgcBWBXg#comment-6b0c9a9896bef1f69f56a8fc) («утверждаю»). This record is Proposed. That approval is not the ADR-specific disposition this record needs before merge, and it is not an implementation or production GO.
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg); concept review [comment](https://trello.com/c/hgcBWBXg#comment-6b0c99c8e93ddcf1bc62ed75); accepted offline evidence [PR #1112](https://github.com/vladimino/iptv-watchlist/pull/1112); [ADR 0174](0174-discovery-only-fast-recovery-cron.md); [ADR 0142](0142-epg-owned-generation-addressed-discovery-slots.md)
**Supersedes:** None. On acceptance it qualifies decision 3 and decision 4 of ADR 0174 and the "no maximum latency" clause of ADR 0142 decision 5 and owner decision R2. Those records stay Accepted and are not rewritten.
**Superseded by:** None

## Context

ADR 0142 decision 5 assigns a verified slot only through the cheap pass of the existing Discovery chunk, after the EPG priority pause, and promises no maximum latency. A completed replay lap then rests 30 minutes, so a verified observation that becomes assignable during the rest waits for the next lap. ADR 0174 decisions 3 and 4 keep a terminal `complete` or `backlog_empty` cheap: the two-minute tick does not create a successor unless a recovery is due. A Watchlist film admitted by an ordinary Sync while Discovery is terminal therefore stays unknown until something else starts a chunk, which the AIR-697 evidence showed is not the 10-minute bound. Alternative A, speeding only a chunk that is already running, was rejected because it does not meet that bound.

The owner selected concept B: a new Watchlist membership or identity readiness is new work in the same EPG generation, and the existing Discovery owner resumes it, including from a terminal stop of that generation. A single film should not wait on the general lap. Ten minutes stays the outer end-to-end limit, not the target delay. Identity proof and the upstream cooldown stay. "Immediate" means the path adds no artificial wait. It is not a promise of zero physical latency and it does not weaken a guard.

## Decision

1. **The trigger is durable Watchlist readiness, not a Discovery admission timestamp.** A successful ordinary Sync admission of a new Watchlist member, or a new trusted identity for a member, is the cause. An eligible Discovery admission that already existed before `replayLapAt` is in scope when the new member needs it. The synthetic case with no `discovery_admission` is not treated as a production defect and does not relax `film_absent`.
2. **One intent, consumed once.** In the same successful admission commit the Sync records the new film ids on the existing Discovery continuation as a durable idempotent intent, keyed by the admission receipt, for the published programme generation. A crash after the membership commit and before that write is recovered by the two-minute tick reading at most the five newest unconsumed admission receipts of that generation. The tick does not scan the ledger, the catalogue or the whole Watchlist. No second queue, scheduler or table is added.
3. **Bound is films, with a continuation.** One successor takes at most five newly admitted films and every observation of those films. Films past five stay on the intent and the continuation carries them. Nothing is dropped because an observation key cap was reached.
4. **Fast path by state, then the existing writers.** Before any create, the owner classifies each film of the intent:
   - a film whose eligible slots are already assigned is served by the existing read-time join; Discovery is not started for it;
   - a verified film with an eligible unassigned slot is assigned by the existing guarded per-slot insert (`assignObservationSlots` or the helper it shares), selected by those observations, not by a page of `replayUnassignedSlots`;
   - an unverified film is a candidate of the existing resolver, limited to the observations of the intent. The result is a verified assignment, a positive unknown (`scheduleKnown: false`) or a positive absence. A title match is not identity.
   The general replay lap, its cursor and its 30-minute rest stay as they are for every other observation. Slot eligibility, identity eligibility, generation, authority and the upstream cooldown are unchanged.
5. **Exactly one successor.** From a terminal `complete` or `backlog_empty` of the same published generation, the existing fast path creates series+1 under the existing owner CAS and the deterministic id `discovery_<generation>_<series>`. The terminal instance id is not reused. The two-minute tick is the fallback when the early ensure did not run. The fast tick, the hourly tick and a live instance overlap on the same CAS. Held authority, quarantine, `recovery_exhausted`, an unelapsed backoff, an EPG priority pause, a projector window, a live foreign lease, a generation mismatch and an unreadable pointer or record fail closed and create nothing. When the intent is empty or already consumed, a terminal stop stays terminal and the tick stays the cheap read of ADR 0174 decision 3.
6. **What ten minutes means.** The outer bound is from Sync completion to a usable film: trusted identity, core metadata and either assigned showings or a typed unknown or absence, visible on `GET /api/watchlist`. Starting a Workflow is not that measurement. A typed breach is visible when the bound is missed. Natural acceptance is separate. This record authorizes no production run.

Not decided: any production Discovery, Sync, TMDB or EPG run, a flag, a Scheduled Task, an Access change, a direct D1 or R2 write, a migration, or a change to the two-minute cron expression.

## Alternatives considered

- **A. Only shorten the rest inside a chunk that is already running.** Rejected by the owner. A terminal Discovery never enters that chunk, so the 10-minute bound is missed whenever Sync lands after the series has stopped.
- **Call `replayUnassignedSlots` with an exact key.** The function pages by cursor and limit. It is not an exact-key contract. The targeted path uses the existing per-slot insert instead and leaves the global cursor and lap untouched.
- **A new scheduler or a Watchlist scan on every tick.** Rejected. The intent is one continuation record written with the admission, and the tick reads that record.

## Consequences

- A small Sync (one to five films) no longer waits for the 30-minute replay lap or for the next EPG publication when the generation is otherwise idle.
- The continuation payload gains an intent. Readers that ignore unknown fields stay valid. A deploy that does not understand the intent leaves it unconsumed until a version that does; the two-minute tick of the old version must not treat the field as a recovery.
- The general lap rest remains, so unassignable observations are not scanned on every chunk.
- Idle ticks stay one workflow read and one published-pointer read when no intent is waiting.

## Recovery and migration boundary

Code rollback stops new wakes. It does not remove an intent already stored, a successor already created, or rows already assigned. No flag, migration or production operation is authorized by this record. The ADR-specific owner disposition is required before merge. Implementation follows only after this record is Accepted.

## Evidence

- **Original decision:** the owner approval of concept B on [AIR-697](https://trello.com/c/hgcBWBXg#comment-6b0c9a9896bef1f69f56a8fc), after the [concept review](https://trello.com/c/hgcBWBXg#comment-6b0c99c8e93ddcf1bc62ed75).
- **Implementation:** not started.
- **Dated verification:** the offline branch-2 evidence of [PR #1112](https://github.com/vladimino/iptv-watchlist/pull/1112) shows the terminal stop, the replay rest and the route. It is not proof of this wake and not SLA proof.
- **Uncertainty:** how often a Sync lands while Discovery is terminal is not measured here. The early ensure is specified; whether the admission commit and the continuation write can share one batch is confirmed at implementation, and a failure to share uses the receipt fallback of decision 2 rather than a new store.

## Follow-ups

The implementation PR, after acceptance, carries the regression named on AIR-697: a fresh Sync after a terminal owner with a really eligible target, the real scheduler, chunk and `GET /api/watchlist`, the ordinary resolver, lost-wake recovery, exact receipt, slot and identity, no route D1 writes (`onQuery` and `onBatch`) and no R2 put or delete on each read, one to five additions, absence against unknown, the Sync-completion measurement and a visible typed breach. The accepted #1112 scenarios are not repeated as a separate research PR. Reference, architecture, runbook and dated evidence change with that implementation, not with this Proposed record.
