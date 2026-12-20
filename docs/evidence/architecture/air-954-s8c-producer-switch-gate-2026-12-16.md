# AIR-954 S8c: Producer switch and old-writer fence — gate package (no activation)

16 Dec 2026. Read-only. This page separates **observed facts** (live reads and static code reading) from **proposed** implementation and acceptance steps. **Nothing was activated, run, reset, superseded or written.** This page and its merge authorize no production operation; the switch is one bounded owner-approved plan with the holdpoints below, and each production operation inside it keeps its existing authorization boundary.

**Successor (20 Dec 2026):** AIR-954 closed as TV-admission, not the Producer switch. Remaining inert code and the operation GO live on [AIR-975](https://trello.com/c/N5U8HWb9). The dated observations below are unchanged.

Card: https://trello.com/c/SiHxLAFZ (historical). Builds on [AIR-949 S8a](air-949-s8a-owed-admission-handoff-2026-12-15.md) and [AIR-953 S8b](air-953-s8b-owed-admission-producer-integration-2026-12-16.md); the inert envelope is in the [owed admission runbook](../../runbooks/canonical-producer-owed-admission.md).

## Part 1 — Observed facts

### Live reads (L0, 16 Dec 2026 about 17:48–18:10 UTC)

| Read | Observed |
| --- | --- |
| `feature_flags` | No registered flag governs the owed stage or the EPG `film_facts` writer. There is nothing to flip: the switch is a code change. |
| `epg_status`, `epg_pipeline_status` (operational) | Published run `aa4b0601-…` `complete`, health `healthy`; authority `d1` / `open`. A Discovery workflow instance was running with a live lease. |
| `producer_chain_operator` status | Film/Person route open, generation 2. Published run generation 540, delivery hold **off**. Seven chains (generations 534–540, one per day) `stopped`, `fail_closed`, `claimed`, `runLinked: false`. |
| `watchlist_membership_operator` status | Marker `sync` generation 1; Watchlist version 29, drained. |
| Worker telemetry (`canonical_producer_epoch_end`, Cloudflare API telemetry read, last 3 days) | Three events found (14, 15 and 16 Dec, 17:00 UTC), each `transition: stopped`, `class: fail_closed`, **`stoppedBy: producer_identity_unresolved`**, about 1.5 s after the claim. Events of 10–13 Dec were not queried; a first, wider query timed out (HTTP 504). The telemetry carries no film or LID. |
| Deployed version | Not re-read here. The Controller's AIR-953 acceptance comment records main `707dcafc`, deployed `88d28c32`, Cloudflare version `1193ef7b-…`. Main has moved since; the switch preflight reads it again. |
| Direct D1 read of the chain table | Refused by the session's permission classifier and not worked around. |

### Operational precondition (observed, not a confirmed RCA)

The last three observed daily chains stopped on the same named snapshot refusal, `producer_identity_unresolved`, before any pass run was linked. That is consistent with the code, which stops `producer_identity_*` snapshot refusals before creating the pass run (`src/canonical-producer-workflow.js`, `src/canonical-producer-chain.js`). It is a focused hypothesis: which LIDs are unresolved, whether the Watchlist snapshot gate is working as designed for a genuinely unresolved raw ID or has regressed, and why four earlier chains stopped, are **not established**. Until the cause is proven and the failure fixed, no pass reaches the owed stage and the card's natural-work acceptance has no sample.

### Callsite trace of the old Film-creating `film_facts` path (main `37a4481`)

The old writer is one logical operation reached by several execution paths, all through `applyFilmFacts` without `requireExisting`:

| Execution path | Where |
| --- | --- |
| Fresh execution of the ordinary plan | `applyEpgUnits` (`src/canonical-epg-producer.js`), driven by the pass in `src/canonical-producer-driver.js` |
| Replan and replay of EPG receipts | `epgReplan` returns the unit input to `reconcileEpg` and `reconcileEpgRun` (`src/canonical-epg-person-producer.js`, called by the driver) |
| Retry | `retryEpgProducerResultsFenced` → `retryEpgProducerResults`, whose due decision can dispose of a unit |

Other `film_facts` producers (dictionary, external ids, metadata sync, catalog enrichment) already pass `requireExisting: true`. `reconcileDiscoveryMovie` and `admitWatchlistItem` are admission owners, not `film_facts` writers; the latter is already fail-closed on `fenceOldWriter`. No flag, control row or `requireExisting` default exists for the EPG path.

### Static finding: the S8b stage does not yet compose with a fenced ordinary plan

`owedAdmissionGate` adds every live `film_facts` target of the run to `liveTargets` (`src/canonical-producer-owed-stage.js`, around lines 111–116) and excludes them from both selections; the resume classifier recognizes only the owed digest. The driver executes the ordinary plan units first, writes durable failures with the ordinary plan digest, and only then calls `beforePassComplete`; `film_person_precondition` is strike-eligible. Once the old writer cannot mint (`requireExisting: true`), a listed Watchlist movie with no Film leaves a live **ordinary** `film_facts` result, which the stage would neither select nor resume. The S8b scenarios exercised an empty or covered plan and so did not reach this path. This is an integration gap to fix on AIR-975 within the reviewed S8b mechanism; no new queue or authority.

## Part 2 — Proposed implementation and acceptance (not done)

### Code changes (reviewed PRs inside the one switch plan)

1. **Fence at the writer.** Enforce the no-mint guard where all three paths meet: `requireExisting: true` on the EPG unit input *and* on the input built by `epgReplan`, so fresh execution, replay and retry all refuse an absent Film (`film_person_precondition`) before any receipt. Test each path separately, including receipt compatibility (a receipt written under the old digest must replay without minting).
2. **Ordinary-plan-to-owed handoff.** Reuse the existing ledger: an ordinary `film_facts` unit refused `film_person_precondition` for a listed, eligible, ownerless movie becomes the durable owed unit (same target, same ledger, no duplicate ownership), then original plan facts and settlement. The stage must stop excluding such a target as merely "live", and the resume classifier must recognize it. LID-first: an unresolved raw ID stays out and remains the admission source's work.
3. **Retry dispatch.** `retryEpgProducerResultsFenced` must call the stage, and the retry driver must preserve and dispatch owed units before its ordinary due disposition, so a retry can never supersede an owed unit that is outside its plan.
4. **Wiring.** `beforePassComplete` = receipt drain then `owedAdmissionGate`, plus `retainOwn`, with budget, deadline and lease bound to the instance meter (runbook).

Tests required in the eventual PR, on the real offline schema through production-shaped entrypoints: the actual listed missing-owner plan with `requireExisting` → ordinary refusal → durable owed → original plan facts → settle once; restart and lost reply; an existing-owner sibling unaffected; unresolved raw ID kept out; replay and retry cannot mint; no `film_admission` receipt.

### Switch plan with holdpoints (one bounded owner-approved plan)

| Holdpoint | Condition to pass | Read-only evidence |
| --- | --- | --- |
| H0 | `producer_identity_unresolved` cause proven, failure fixed, a Producer chain completes a pass for a published run **naturally** | chain status, epoch-end telemetry; no forced run, lease reset, supersede or hold change |
| H1 | Pre-activation boundary, before the live deploy and read back afterward: read the **deployed artifact** and the actual Producer Workflow instance and lease state. Distinguish an old version that can still write from one that cannot under the existing fences; do not assume old code ends with the published run's lease, and an older instance already fenced from writing need not be artificially drained | instance and lease readback at the operation |
| H2 | Code of items 1–4 merged and deployed together as one reviewed unit (the fence must not precede the handoff), exact-head CI 4/4 | deployed artifact version equals the merge head |
| H3 | Natural work only: published run completes; owed units settle once with original facts; no false `current`; no `film_admission` receipt; sibling isolation; a systemic stop, if it occurs naturally, is durable and resumes | authorized reads; no artificial generation, no induced fault (offline fixtures cover faults) |

Stale chains are not terminalized to tidy the ledger; the owner `supersede` operation is used only if the diagnosis proves it necessary, under its own gate.

### Stop and rollback criteria

Stop and hold (no retry, reset or supersede): `receipt_state_conflict`; any `film_admission` receipt; `film_person_precondition` for a Film that exists; open `film_facts` results growing after the first full pass; an owed unit whose digest no longer matches its source across two generations; a new `fail_closed` stop; deployed version differing from the approved pin.

Rollback: a code revert does not revert data. The stage must not be unwired while owed units are live (the sweeps would supersede them `left_plan` and drop the obligation); drain first. Reverting the fence alone is acceptable only when no wrong-state result remains. Admitted Films, applied receipts and settled units stay as history. If no natural sample appears, the card goes to `Верификация` with the unproven criterion named, not to Done.

### Limits carried forward

- No sealed Discovery departure witness: an owed unit whose source never returns stays open and keeps the pass off `current`; no departure policy is invented.
- Real budget, wall time and sub-request cost of the stage inside the Workflow meter is unmeasured.
- S5, S7, S13 and fast recovery are accepted history through the AIR-949 checklist; the relevant present pins are verified at the actual operation, not re-proved from scratch.
- No schema, flag, Task or queue is proposed; if the diagnosis proves a new control is needed, it is a separate gated card and no number is reserved.
