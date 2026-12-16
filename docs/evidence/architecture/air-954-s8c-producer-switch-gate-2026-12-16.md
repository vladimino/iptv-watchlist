# AIR-954 S8c: Producer switch and old-writer fence — gate package (no activation)

16 Dec 2026. Read-only. This page presents the exact safe order to switch the Producer to owed Film admission and to fence the old Film-creating `film_facts` path, with live readbacks, stop and rollback criteria. **Nothing was activated, run, reset or written.** Every step marked *GO* needs its own owner-approved operation; this page and its merge authorize none of them.

Card: https://trello.com/c/SiHxLAFZ. Builds on [AIR-949 S8a](air-949-s8a-owed-admission-handoff-2026-12-15.md) and [AIR-953 S8b](air-953-s8b-owed-admission-producer-integration-2026-12-16.md); the integrated path and its inert envelope are in the [owed admission runbook](../../runbooks/canonical-producer-owed-admission.md).

## Live readbacks (L0, 16 Dec 2026 about 17:48–17:50 UTC, 18:48–18:50 Madrid)

| Read | Observed |
| --- | --- |
| `feature_flags` | No registered flag governs the owed stage or the EPG `film_facts` writer. 24 of 27 flags absent; `MONITOR=off`, `MONITOR_TRANSPORT=telegram`, `AVAILABILITY_SOURCE_REFS=on`. There is no flag to flip for this switch: it is a code change (below). |
| `epg_status` | Mode `cloudflare`, run `aa4b0601-…` published and `complete`, health `healthy`, 0 consecutive failures. |
| `epg_pipeline_status` (operational) | Authority `d1` / `open`, generation 442431. Discovery workflow instance `…_3` is **running** (3 chunks remaining, lease live until 17:50:27 UTC). |
| `producer_chain_operator` status | Film/Person route open, generation 2. Published run generation 540. Delivery hold **off**. Seven chains (generations 534–540, one per day) all `stopped`, `recoveryClass fail_closed`, `claimed: true`, `runLinked: false`. Six are eligible for the owner supersede; the 540 chain is the current published run. |
| `watchlist_membership_operator` status | Marker `sync` generation 1, baseline version 4; Watchlist version 29, drained; seven non-terminal Producer chains. |
| Deployed version | Not re-read here. The Controller's AIR-953 acceptance comment records main `707dcafc`, deployed `88d28c32` (ahead 1), Cloudflare version `1193ef7b-cc6d-490f-b658-7b975a2a7e2d` at 18:33 Madrid. Main has moved since (#1675, #1678); the activation operation must read the version again. |
| Chain `stopped_by` code | **Unread.** A direct read of `canonical_producer_chain` was refused by the session's permission classifier, and was not worked around. |

S5, S7, S13 and fast recovery are taken as accepted through the AIR-949 checklist (card prerequisite, complete); they were not re-proved here.

## Finding that blocks a GO today

Seven consecutive daily Producer chains stopped `fail_closed` without ever linking a pass run. Whatever stops them happens before `runEpgProducerPass`, so the owed stage could not run even if it were wired, and the natural-work acceptance the card requires (no loss, no false complete, durable resumption) would have no sample. This is a precondition gap, not a verdict on S8b: the cause (`stopped_by`) is unknown. Per the RCA rule, it needs a read-only RCA (the stop code per chain, the matching Worker logs through the Cloudflare observability read skill) **and a fix of the proven mechanism** before the switch can be accepted. Opening that RCA is a recommendation, not something this card performs.

## Old Film-creating paths (callsite trace on main `37a4481`)

| Path | Creates a Film? | Fence |
| --- | --- | --- |
| `applyEpgUnits` → `applyFilmFacts` (`src/canonical-epg-producer.js`), the live EPG `film_facts` plan | **Yes**, when the Film is absent: its input does not set `requireExisting` | None exists. The fence is a code change: set `requireExisting: true` on the EPG unit input, so an absent Film is refused `film_person_precondition` before any receipt and never created. There is no flag or control row, and none is proposed. |
| `canonical-dictionary-producer.js`, `canonical-film-external-ids-producer.js`, `canonical-metadata-sync-producer.js`, `catalog-enrichment-producer.js` | No: `requireExisting: true` already | none needed |
| `reconcileDiscoveryMovie` (Discovery sweep, `canonical-discovery-admission-producer.js`) | Admission owner, not a `film_facts` write; same unified admission the owed stage reuses | none needed |
| `admitWatchlistItem` (Diary, rated candidates, batch admitter) | Admission owner | already fail-closed on `fenceOldWriter` |

So the set of old `film_facts` writers to fence is exactly one: the EPG plan unit.

## Proposed order (each step is a separate GO and a separate PR or operation)

0. **Resolve the precondition.** Read-only RCA of the seven `fail_closed` stops and a delivered fix; a chain that completes a pass for the published run. Stale chains of unpublished runs are terminalized only through the existing owner operator (`producer_chain_operator supersede`) with its own GO, and only while the hold is on; do not reset leases.
1. **Wire the stage (additive).** One reviewed code PR, change in `src/canonical-producer-workflow.js` as the runbook describes (`beforePassComplete` = receipt drain, then `owedAdmissionGate`; `retainOwn`; budget, deadline and lease bound to the instance meter; the retry entrypoint `retryEpgProducerResultsFenced` calls the same stage). It is compatible with the old EPG writer: a Film the EPG plan minted already has an owner, so the stage selects nothing for it. Deploy only with CI 4/4. Read back: deployed version equals the merge head; no `film_admission` receipt; no `receipt_state_conflict`.
2. **Let Producer instances on the old code finish.** A Workflow instance started on the previous version keeps running that code. Do not fence while any chain holds a live lease of the old version (read `producer_chain_operator status`: no non-terminal chain of the published run with a live lease; wait for the natural drain, never reset).
3. **Fence the old writer.** One reviewed code PR: `requireExisting: true` on the EPG unit input and a test that an absent Film is refused with no receipt and no Film. Ordering note: this must come after step 1 is live and observed, because from this deploy on a movie with no owner can only be admitted by the owed stage; shipping it first would refuse such facts with no one owing them.
4. **Observe natural work only.** Required evidence, from authorized reads: a published run completes; owed units (if any exist naturally) settle once with original facts; `open_at_completion` is 0 or visibly open coverage; no false `current`; no `film_admission` receipt; sibling movies unaffected; a systemic stop, if it happens naturally, is durable and the next pass resumes. No artificial generation, no forced run, no induced fault (the offline fixtures cover fault cases). If no natural sample appears, the card moves to `Верификация` with the unproven criterion named, not to Done.

## Stop and rollback criteria

Stop and hold (no retry, no reset): any `receipt_state_conflict`; any `film_admission` receipt; `film_person_precondition` for a Film that exists; open `film_facts` results growing after the first full pass; an owed unit whose digest no longer matches its source across two generations; a new chain `fail_closed` stop; deploy version differing from the approved pin.

Rollback: code revert does not revert data. Step 3 may be reverted only after confirming no wrong-state result remains; step 1 must **not** be unwired while owed units are live (the sweeps would supersede them `left_plan` and silently drop the obligation). Drain first: passes until no live owed unit remains. Admitted Films, applied receipts and settled units stay as history.

## Limits carried into the gate

- No sealed Discovery departure witness: an owed unit whose source never returns stays open and keeps the pass off `current`. No departure policy is invented here.
- Real budget, wall time and sub-request cost of the stage inside the Workflow instance meter are unmeasured; step 1 must bind and observe them.
- The chain stop cause and the current deployed version are the two facts this package could not establish itself.
- Schema, flag, Task and queue: none required; if the RCA proves a new control is needed it is a separate card and gate, with no number reserved.
