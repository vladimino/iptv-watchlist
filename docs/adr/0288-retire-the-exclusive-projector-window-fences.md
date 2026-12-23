# ADR 0288: Retire the exclusive projector window and its Discovery and EPG fences

**Status:** Proposed  
**Original decision date:** unknown (not yet accepted)  
**Recorded at:** 2026-12-23  
**Approval source:** not documented. The Product Owner approved the direction for [AIR-1064](https://trello.com/c/bsYF2fmV) on 2026-12-23; this text still needs its own explicit acceptance.  
**Related work:** [AIR-1064](https://trello.com/c/bsYF2fmV), [AIR-872 disposition](../evidence/architecture/air-872-projector-retirement-disposition-2026-12-23.md) (follow-up F2, sections 4.2, 4.5, 8)  
**Supersedes:** if accepted, in part: [ADR 0103](0103-projector-exclusive-window.md) (the whole window protocol), [ADR 0162](0162-d1-only-authority-retire-rollback-toolchain.md) (one item of decision 4), [ADR 0135](0135-epg-priority-discovery-pause.md) (two points of decision 5), [ADR 0164](0164-controlled-discovery-workflow-rollover.md) (the window part of decisions 1 and 2), [ADR 0115](0115-discovery-operational-status-view.md) (the window record of decision 2), [ADR 0155](0155-retire-enrichment-projector-cron.md) (decision 3, and the retention of the Discovery window fence in decision 4 and the later disposition)  
**Superseded by:** None

## Context

[ADR 0103](0103-projector-exclusive-window.md) added a one-row `projector_window` (migration 0018) so that the D1 enrichment projector could take a stable Discovery generation. [ADR 0155](0155-retire-enrichment-projector-cron.md) retired the projector, and AIR-512 retired its selector, so no caller can request a window any more. The request, grant and release functions have no caller outside tests. The readers remained: Discovery lease admission, three lease-free generation writers, recovery writers, the EPG publication paths, the controlled rollover preflight, the operational status view and the migration-window operator. They cost reads and code paths and they keep a dormant table from being dropped. Five Accepted records name those readers, so removing them changes Accepted contracts.

The same retirement left one more clause behind. [ADR 0155](0155-retire-enrichment-projector-cron.md) decision 3 keeps `src/d1-enrichment.js` and keeps `d1EnrichmentStatus` as the projector diagnostic on `/api/d1/status`. [ADR 0223](0223-retire-unused-d1-catalog-http-views.md) decision 5 later took the retired projector off that status contract without naming ADR 0155; nothing calls the function now. [AIR-1063](https://trello.com/c/GvMSZOEo) ([PR #2063](https://github.com/vladimino/iptv-watchlist/pull/2063)) removes the module in a separate pull request.

## Decision

The exclusive projector window is retired as a protocol. **No runtime or operator code reads, writes or names `projector_window` in SQL.** A row stored in the table has no effect.

1. **ADR 0103** is superseded as a whole: request, grant, hold, release, expiry, the admission refusal, the held-window predicate of the lease-free writers, the Workflow soft wait and checkpoint retry for a window refusal, and the EPG busy answer for a window.
2. **ADR 0162 decision 4:** the item "the Discovery `projector_window` fence" is withdrawn from the kept list. Every other item of that decision stays.
3. **ADR 0135 decision 5:** `projector_window` leaves the closed list of soft-busy reasons that can be answered, and the sentence that gives `epg_priority` precedence over it is withdrawn. The pause itself is unchanged.
4. **ADR 0164 decisions 1 and 2:** the preflight no longer reads the window, and `eligible` no longer requires that no window is active. The blockers `projector_window` and `projector_window_unreadable` and the field `gates.window` are removed. Every other condition stays.
5. **ADR 0115 decision 2:** the operational view no longer reads the window record. The public field `projectorWindow` stays as the constant `{state:'idle',expiresAt:null}` until the next `schemaVersion` of that view, which may remove it.

6. **ADR 0155 decision 3** is superseded: `src/d1-enrichment.js` does not have to stay, and `d1EnrichmentStatus` is not a diagnostic of `/api/d1/status`. The module may be deleted once no other code imports it. The status contract is the one of ADR 0223 decision 5. The sentence of ADR 0155 decision 4 and of its later disposition that keeps Discovery refusing a held `projector_window` row is superseded with the fence. The rest of ADR 0155, the retirement of the projector and of its selectors, stays.

Unchanged and still required on the same write paths: the `discovery_lease` fence, the authority generation compare and increment, the EPG-priority pause predicate ([ADR 0135](0135-epg-priority-discovery-pause.md), [ADR 0175](0175-epg-priority-holds-until-run-complete.md)), the generation and recovery pins and the fail-closed answers for held, loading or unreadable authority.

Stored values stay readable: fault and notice reasons equal to `projector_window` recorded earlier still decode, and positions in stored reason lists do not move.

### Records that mention the window and are not reopened

- [ADR 0175](0175-epg-priority-holds-until-run-complete.md) (decision 7) lists the window as unchanged by that record; its own decision is unaffected.
- [ADR 0118](0118-discovery-report-failure-notice.md): the hourly close no longer waits for a window. The bounded close retry and the same-tick reconcile retry of AIR-428 existed only for it and are removed; a refused write follows the existing `report_failed` path or a later tick.
- [ADR 0141](0141-producer-workflow-chain-protocol.md) lists an open projector window among the signals a producer yields to, and in V-13. That signal can no longer occur; the other signals are unchanged.

### Delivery status and limits

The code, tests and documentation for decisions 1 to 5 are in the same pull request as this record; the deletion that decision 6 permits belongs to AIR-1063. Nothing is deployed, activated or production verified by it. Not decided here: dropping `projector_window`, `projection_state` or `projection_fence`, deleting any lease row, any migration number or apply, and the other projector residue.

## Alternatives considered

- **Keep the fences until the table is dropped.** The disposition orders the code removal before the drop, because a removed table would otherwise stop the migration-window operator as `state_unreadable`.
- **Remove the `projectorWindow` status field at once.** Rejected in the disposition (section 4.5): it changes a published shape for a naming gain, and external callers cannot be enumerated from the repository.

## Consequences

- Fewer D1 reads and statements on the write and status paths, and fewer failure branches.
- A window can no longer be used to hold Discovery back by writing the row. A future need for exclusive access needs a new decision.
- A refused Discovery write is no longer retried inside the same cron tick.
- External readers of `projectorWindow` see the answer an absent table always gave.

## Recovery and migration boundary

The change is code only and reversible by a code rollback; the table and its row are untouched. Before deployment an authorized read must show the row `idle` or expired, so that no live hold is silently ignored. This record authorizes no production operation, migration, flag change or data write.

## Evidence

- **Original decision:** direction on [AIR-1064](https://trello.com/c/bsYF2fmV), 2026-12-23; acceptance of this text not recorded.
- **Implementation:** the pull request that adds this record.
- **Dated verification:** not recorded.
- **Uncertainty:** the current production row state is not read here; consumers of the public field outside this repository are unknown.

## Follow-ups

The table drop is follow-up F3 of the [AIR-872 disposition](../evidence/architecture/air-872-projector-retirement-disposition-2026-12-23.md). On acceptance, the lifecycle headers of the six affected records and their registry entries are marked in the same change that records the acceptance.
