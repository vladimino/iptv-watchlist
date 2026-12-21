# ADR 0266: A local identity refusal quarantines that listed film and the Canonical Producer continues; repair retries later on the same published generation

**Status:** Accepted  
**Original decision date:** 2026-12-20 (Europe/Madrid)  
**Recorded at:** 2026-12-20  
**Approval source:** Product Owner GO 20 December 2026, 18:42 Europe/Madrid (this Project chat): quarantine the bad film, continue Producer, retry later — the same pattern as neighbouring pipelines; raise Producer reliability; control the listed lid MNfO (The Get Out 2026). Recorded on [AIR-978](https://trello.com/c/2APDTBIj#comment-6b2814f771f9ade8b58e45b9). Authorizes the agreed implementation, tests, documentation and routine delivery; it authorizes no production operation (no flag, Watchlist, Producer run, lease reset, Task, Access, migration apply or forced identity write).  
**Related work:** [AIR-978](https://trello.com/c/2APDTBIj); Stage 0 reader floor [AIR-708](https://trello.com/c/lAym8DY5); Accepted design [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) ([AIR-699](https://trello.com/c/P8EgUwlJ)). Related, not mixed: [AIR-975](https://trello.com/c/N5U8HWb9) S8c, [AIR-977](https://trello.com/c/ars3pDTC). [AIR-711](https://trello.com/c/f4Q3DTBX) Stage 1 stays **Приостановлено** — this record does not resume it.  
**Supersedes:** None. It **qualifies** [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) (isolation, quarantine and same-generation retry on the already-delivered Stage 0 reader floor, without Stage M / migration 0060 / `repaired` Events), [ADR 0226](0226-proof-gated-restart-of-identity-unresolved-producer-stop.md) decision 2 (the snapshot proof of a historical `fail_closed` restart) and [ADR 0265](0265-producer-identity-restart-on-the-two-minute-tick.md) (the same proof on the two-minute tick).  
**Superseded by:** None
**Amended by ADR 0269:** [ADR 0269](0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted** 2026-12-21, option C + C-gap; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1827#issuecomment-7917877290)) drops `film_credits` from decision 3 repair-lite required children at D8b retirement (`film_facts` and person units remain). Current runtime does not require the credits child (`EPG_FILM_CREDITS_RETIRED=true`). This record stays **Accepted**. Metadata D8c stays AIR-818.

## Context

Confirmed on `main` before this change:

1. **One unresolved listed lid still fail-closed the whole Producer.** `acquireSealedSnapshot` folded `resolveSourceIdentitiesEach` through `resolveSourceIdentities`. Any local `producer_identity_unresolved` / `_ambiguous` / `_redirect_chain` returned `ok:false` and the Workflow stopped the chain `fail_closed` before a plan existed. Production membership is `sync` ([ADR 0203](0203-watchlist-membership-letterboxd-single-writer-projection.md)); a dropped id is no longer mistaken for a departed Film. The live control is the listed lid MNfO (The Get Out 2026).
2. **Skip-only was rejected.** The owner product is not "omit one lid and finish". Neighbouring pipelines (unified admission, Watchlist membership, Catalog Enrichment) already isolate a typed refusal: the rest proceeds, the refusal is durable pending work, and a later pass retries it. Producer reliability needs that pattern.
3. **Stage 0 is already delivered; Stage 1 is held.** [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) Accepted the per-film obligation (`kind='film_identity'`), coverage, retry skip and a later repair Event (migration 0060, [AIR-711](https://trello.com/c/f4Q3DTBX)). [AIR-708](https://trello.com/c/lAym8DY5) delivered the reader floor: `liveCoverageObligations` counts live `film_identity`; `dueResults` and the kind/id sweep leave those rows alone. AIR-711 stays suspended. Isolation must not apply 0060, must not write `repaired` Events, and must not wait for Stage 1.

## Decision

**Scope.** Under `watchlist_membership_authority.mode = sync` only. Legacy `producer` mode keeps the global snapshot stop. No schema, flag, Task or production writer is authorized.

### 1. Isolate, then quarantine — never skip

For `producer_identity_unresolved`, `_ambiguous` and `_redirect_chain` of one listed source id, `acquireSealedSnapshot` returns `ok:true` with the resolvable targets plus `identityRefused`. The ordinary pass plans those refusals as `kind='film_identity'` entries (`unit_id` = the raw source id). Each becomes a durable `refused_recoverable` result with a valid prerequisite stamp. Healthy Films, credits and persons of the sealed list are planned, applied and receipted exactly as today. The refused id contributes no Film, credit, person or `departed` entry; nothing is guessed, spelled into `film:<lid>`, or released. Membership stays with the Sync.

A skip without a durable obligation is not this decision.

### 2. The pass completes, honestly partial

The pass reaches `complete` when every unit has a durable outcome, including live `film_identity` rows. `passed` means this pass visited every unit, not that coverage is settled. Freshness stays `partial` while any live `film_facts` or `film_identity` exists (AIR-708 / ADR 0228 decision 6). There is no second `passed` outcome for the same `(P, g)`.

### 3. Retry later on the existing ticks (repair-lite)

The same two-minute `reconcileProducerRecovery` and hourly `reconcileProducerChain` own retry. There is no new cron, queue or scheduler.

On a **complete** chain of the published `(P, g)` with live `film_identity` rows of that generation, the tick lists those rows and calls `resolveSourceIdentitiesEach` on their raw ids (read-only). If none now resolve, it waits (no write). If at least one target exists, it reopens the chain of the **same** generation (`reopenRepairChain`: marker fence, authority pin, revision CAS, `reopen_count`, new epoch, deterministic instance id).

The successor **recognises repair from durable state**: the run of that label is already `passed` with the applied claim, and (when the outcome schema is active) the `passed` outcome row `(P, g)` exists. Repair mode does not rebuild the full plan, does not call `openEpgRun` / the ordinary pass / `completeChain`, and does not drain the full-plan receipts. It applies `film_facts` (and dependent person/credits) only for newly resolved targets, with `requireExisting:true` and the existing appliers and receipt keys, then settles those `film_identity` rows `prerequisite_resolved`. A recoverable or permanent child failure leaves that obligation live. A systemic or unclassified failure stops the chain. Completion is `completeRepairChain` (`completeChainStatements` only): **no** second `passed` row and **no** `repaired` Event (AIR-711 / 0060 stay held).

Same-run sweep still skips live `film_identity` (Stage 0). On a generation move, a sealed listed-id **witness** (`identityWitness`) is D11-lite: absent → `left_plan`; present as `film_identity` in this plan → `newer_run`; listed but now a Film unit → leave live for repair-lite. Without the witness, Stage 0 skip stays. Full Decision 11 transfer and the aggregate `repaired` Event remain AIR-711.

### 4. Historical `fail_closed` restart (qualifies ADR 0226 / 0265)

A chain already stopped `producer_identity_unresolved` / `fail_closed` for this `(P, g)` still uses `proveAndRecoverIdentity` / `recoverIdentityChain`. The proof is a **systemic-ok** sealed snapshot: readable, membership `sync`, same published generation. Remaining local quarantines are **not** a wait — the successor isolates them as in Decision 1. Unreadable, not-sync or generation mismatch still wait. Caps, the identity ledger (`identity_restarts < 5`) and every other fail-closed class stay. Cadence stays ADR 0265 (two-minute primary, hourly fallback).

### 5. Global fail-closed set is unchanged

`producer_identity_bounded`, `producer_identity_unreadable`, marker/generation/membership unreadable, fence/CAS/receipt stops and legacy `producer` mode still fail the snapshot or the chain closed.

```mermaid
flowchart TD
    snap["acquireSealedSnapshot of P,g"] --> mode{"membership sync?"}
    mode -->|"no, or systemic code"| stop["fail_close the chain"]
    mode -->|"yes"| local{"local identity refusal?"}
    local -->|"none"| pass["ordinary pass of every listed Film"]
    local -->|"one or more listed ids"| iso["plan healthy Films; quarantine each refusal as film_identity"]
    iso --> done["pass complete; freshness partial while live"]
    done --> tick["2-minute tick or hourly: live film_identity of this P,g?"]
    tick -->|"none resolved"| wait["typed wait, no write"]
    tick -->|"at least one target"| repair["reopenRepairChain same generation"]
    repair --> lite["repair-lite: apply resolved targets, settle, completeRepairChain"]
    lite -->|"still live rows"| tick
    lite -->|"none live"| current["freshness current"]
    hist["historical fail_closed identity stop"] --> proof{"systemic-ok snapshot?"}
    proof -->|"unreadable / not sync / moved g"| wait
    proof -->|"sync, readable, same g"| restart["recoverIdentityChain; successor isolates remaining"]
```

Not decided: AIR-711 Stage 1, migration 0060 apply, `repaired` Events, AIR-975 S8c, Watchlist mutation, any production operation. Merging does not itself run the Producer; the first natural two-minute tick after deploy may restart a historical fail-closed chain into an isolated pass.

## Alternatives considered

- **Skip the bad lid and complete:** rejected by the owner; a skip without a durable obligation loses the film and has nothing to retry.
- **Keep the global snapshot stop:** rejected; one unresolved listed lid (MNfO) fail-closes every other Film of the generation.
- **Wait for AIR-711 / migration 0060 / `repaired` Events:** rejected while that card is Приостановлено; Stage 0 already has the obligation kind, coverage and retry skip.
- **Rebuild the full plan on repair:** rejected (ADR 0228); a changed fingerprint against a passed run is `producer_cas_lost`, and `completeChain` cannot insert a second `passed` row.

## Consequences

Under sync, one bad listed lid no longer stops the Producer. The generation is honestly `partial` until the quarantined ids resolve and repair-lite settles them. Historical fail-closed identity stops restart from a systemic-ok snapshot rather than waiting for every lid. Stage 1 repair Events and 0060 stay held; coverage already counts live `film_identity`. Legacy producer mode is unchanged.

## Recovery and migration boundary

Code, tests and documentation only. Reverting the code restores the global snapshot stop for new passes; live `film_identity` rows stay and remain counted by Stage 0. Deployment grants no production run, flag, Watchlist write, Producer start, lease reset, Task, Access or D1 apply.

## Evidence

- **Original decision:** [AIR-978 owner GO](https://trello.com/c/2APDTBIj#comment-6b2814f771f9ade8b58e45b9)
- **Implementation:** this change set
- **Dated verification:** offline tests in `tests/canonical-producer-identity-isolation.mjs` (mixed MNfO-shaped list, all-refused, empty, ambiguous, repair-lite without a second `passed`, hourly reopen), plus regressions in `tests/canonical-producer-chain.mjs`, `tests/canonical-producer-fast-path.mjs` and `tests/canonical-producer-driver.mjs`
- **Uncertainty:** natural-run behaviour on production after deploy (the live MNfO lid, if still listed)

## Follow-ups

[AIR-711](https://trello.com/c/f4Q3DTBX) remains the held Stage 1 (`repaired` Events, migration 0060, full Decision 11 transfer). This record does not resume it.
