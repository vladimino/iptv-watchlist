# ADR 0265: A proof-gated `producer_identity_unresolved` Producer restart runs on the two-minute tick of the same published generation

**Status:** Accepted  
**Original decision date:** 2026-12-20 (Europe/Madrid)  
**Recorded at:** 2026-12-20  
**Approval source:** Product Owner GO 20 December 2026, 18:14 Europe/Madrid (Film Admission Project); recorded on [AIR-977](https://trello.com/c/ars3pDTC#comment-6b280db7bc226cf696bc03ac). Authorizes the agreed implementation, tests, documentation and routine delivery; it authorizes no production operation (no flag, Watchlist, Producer run, lease reset, Task, Access, migration apply or forced identity write).  
**Related work:** [AIR-977](https://trello.com/c/ars3pDTC); precedent [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decision 6 (AIR-772) and [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md) (AIR-698). Related, not mixed: the AIR-975 S8c Producer switch ([AIR-975](https://trello.com/c/N5U8HWb9)) — listed identity-unresolved lids remain a fail-closed snapshot stop; this record only changes when the existing restart fires.  
**Supersedes:** None. It **qualifies** [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decisions 5, 6.2, 6.3 (rule 2), 6.5, 7 and 8 (the proof-gated cadence and the idle-path snapshot sentence) and [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md) decision 2 (hourly-only cadence). Proof, fences, same-generation pin, sync-owned membership, the ledger cap and every other fail-closed class stay. **Qualified by [ADR 0266](0266-producer-identity-quarantine-and-same-generation-repair.md)** (Accepted 2026-12-20, AIR-978): the snapshot proof is a systemic-ok snapshot; remaining local quarantines are not a wait; a complete chain with live `film_identity` may reopen for repair-lite on this tick (rule 12).  
**Superseded by:** None

## Context

Confirmed on `main` (`src/canonical-producer-workflow.js` `fastProducerRule` / `reconcileProducerRecovery`, `src/canonical-producer-chain.js` `recoverIdentityChain`):

1. **The identity stop is already proof-gated.** [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md) restarts a chain stopped `producer_identity_unresolved` (`fail_closed`) only after a fresh read-only `acquireSealedSnapshot` of the same published `(P, g)` resolves every listed id, membership is `sync` (ADR 0203), and the restart passes the existing fences. The elapsed-time recovery window does not apply. Under the proven ledger schema the single budget is `identity_restarts < 5` ([ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) decision 7).
2. **The two-minute path noops that stop.** [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) 6.3 rule 2 lists `stopped_by=producer_identity_unresolved` with the other fail-closed classes as `noop`. `fastProducerRule` returns `identity_gated`. The hourly `reconcileProducerChain` is the only actor that runs `recoverIdentityChain`. After listed lids resolve, the chain can sit stopped until the next hour.
3. **The owner GO.** Change the live rule so the existing 2-minute recovery tick restarts that fail-closed identity stop on the **same** published generation once the listed lids resolve. Do not wait for hourly `recoverIdentityChain`. Do not mix this into the AIR-975 S8c switch except as a related identity-gate.

## Decision

### 1. Cadence only

The existing `1-59/2 * * * *` `reconcileProducerRecovery` admits the **same** proof-gated identity restart that the hourly reconcile already runs. There is no new cron, Scheduled Task, flag, queue, schema, store or SQL write path. The hourly `reconcileProducerChain` keeps the same helper as a residual fallback (overlap is the existing revision CAS and deterministic instance id; exactly one fenced writer). Initial launch, supersede, relaunch, reopen, authority-class restarts and every other fail-closed / terminal / exhausted stop stay hourly or owner-gated as today.

### 2. Eligibility (qualifies ADR 0238 6.3 rule 2)

On a proven new ledger schema, for the published `(P, g)`:

| Chain row | Fast path |
|---|---|
| `stopped`, `recovery_class=fail_closed`, `stopped_by=producer_identity_unresolved`, `input_generation=g` | **identity**: one shared `proveAndRecoverIdentity` (caps before the probe; then one sealed snapshot of this `(P, g)`; then `recoverIdentityChain`) |
| `stopped` with that code and any other class | `noop` `identity_gated` (not a `recoverChain` candidate) |
| `stopped` `fail_closed` / `terminal` / `exhausted` / `authority` without that code | `noop` (unchanged; **authority classes are never fast-retried**) |

The due function of ADR 0238 decision 5 does **not** gate this restart (ADR 0226: elapsed time is not the evidence). Caps, a partial or unreadable ledger, a moved generation, non-sync membership, an unresolved or unreadable snapshot and a lost CAS are typed non-decisions or `held` as today. A capped or schema-invalid row on the fast tick is a typed `noop` (`identity_capped` / `progress_schema_invalid`); the hourly tick still records a persisted `held` outcome when the immutable stop row was `eligible`.

### 3. Snapshot cost (qualifies ADR 0238 6.2)

An **idle** tick (nothing identity-stopped on the published `P`) still acquires no snapshot, builds no plan, drains no outcomes and writes nothing. The idle statement ceiling (40) is unchanged. Only an identity-stopped published chain acquires one sealed snapshot of that `(P, g)`. No evidence is a wait (no write).

### 4. Same generation, same fences

The successor is the ordinary fenced restart of ADR 0226: marker fence, authority pin of `(P, g)`, revision CAS, new epoch, deterministic instance id, `identity_restarts + 1` under the proven new schema, schema trigger, create revalidated immediately before. The published generation does not change. Units and receipts resume from the durable cursor. The fast path still skips held-outcome drain (hourly fallback). Overlapping fast and hourly ticks remain one fenced writer.

Not decided: the AIR-975 S8c writer switch, Watchlist mutation, any production operation. Per-film isolation of new snapshots is [ADR 0266](0266-producer-identity-quarantine-and-same-generation-repair.md). Merging does not itself restart production; the first natural two-minute tick after deploy may, once a systemic-ok snapshot holds.

```mermaid
flowchart TD
    tick["Cron 1-59/2: reconcileProducerRecovery"] --> rule{"Published chain stopped<br/>fail_closed identity?"}
    rule -->|"no"| other["rules 1 and 3-11 unchanged"]
    rule -->|"yes"| cap{"Ledger cap and schema?"}
    cap -->|"capped or invalid"| idle["typed noop, no write"]
    cap -->|"open"| snap["one sealed snapshot of the same P,g"]
    snap -->|"unreadable, not-sync, generation mismatch"| wait["identity_wait, no write"]
    snap -->|"systemic-ok snapshot (ADR 0266)"| cas["recoverIdentityChain: same generation,<br/>revision CAS, identity_restarts+1"]
    cas --> create["create deterministic successor"]
    hourly["Hourly reconcileProducerChain<br/>same proof helper, residual fallback"] --> cap
```

## Alternatives considered

- Keep identity hourly-only (ADR 0238 6.3 rule 2 as written): rejected by the owner GO; listed lids that resolve still wait up to an hour.
- Restart identity through `recoverChain` / the due ladder: rejected; elapsed time is not proof (ADR 0226).
- A new scheduler, flag or operator restart: not needed; the two-minute tick and `recoverIdentityChain` already exist.

## Consequences

Once a systemic-ok snapshot of the same `(P, g)` holds, the next ordinary two-minute tick can restart a historical fail-closed identity stop instead of the next hour. Remaining local quarantines are isolated by [ADR 0266](0266-producer-identity-quarantine-and-same-generation-repair.md), not a wait. A flapping identity is still bounded by `identity_restarts < 5`. Identity-stopped ticks pay one snapshot; idle ticks do not. Under sync, new snapshots no longer fail closed on one unresolved listed lid.

## Recovery and migration boundary

Code, tests and documentation only. Reverting the code restores hourly-only identity restart. Deployment grants no production run, flag, Watchlist write, Producer start, lease reset, Task or Access change.

## Evidence

- **Original decision:** [AIR-977 owner GO](https://trello.com/c/ars3pDTC#comment-6b280db7bc226cf696bc03ac)
- **Implementation:** this change set
- **Dated verification:** offline tests in `tests/canonical-producer-fast-path.mjs` (identity wait, partial/untrusted claim, same-generation restart, cap-before-probe, overlapping hourly CAS)
- **Uncertainty:** natural-run behaviour on production after deploy

## Follow-ups

AIR-975 S8c remains a separate card. Per-film isolation stays ADR 0228.
