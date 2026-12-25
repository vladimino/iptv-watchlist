# ADR 0299: An owner-started Person search parity pass advances itself on the existing two-minute tick

**Status:** Proposed  
**Original decision date:** unknown (proposed; the owner asked for a self-running pass, the number and option are not yet decided)  
**Recorded at:** 2026-12-25  
**Approval source:** not documented  
**Related work:** [AIR-980](https://trello.com/c/hWC41MdJ), [PR #2239](https://github.com/vladimino/iptv-watchlist/pull/2239)  
**Supersedes:** None. It qualifies [ADR 0174](0174-discovery-only-fast-recovery-cron.md) and [ADR 0259](0259-catalog-enrichment-fast-recovery-on-the-existing-two-minute-tick.md) (a further participant of the two-minute firing).  
**Superseded by:** None

## Context

The parity pass of the Person search index ([ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md)) advances only by owner-operator calls, each approved by a person. About 243 000 Persons at a few hundred per call cannot be verified that way.

## Decision

One owner `start` call (`confirmGo` and the expect pins) lets the existing `1-59/2 * * * *` firing continue the parity pass: one portion per firing, its own promise and catch, a lease in a private R2 object, a pause from 15:30 to 17:30 UTC, and permanent stop conditions ([runbook](../runbooks/person-search-index-backfill.md#self-running-parity-pass-air-980)). It runs `parity` only: no index write, no `apply`, no `open_marker`. No new cron, Scheduled Task, flag or migration. The `start` call is the operation-specific GO of ADR 0270 decision 9 for the reads of that run. It is not a general licence to run other operators unattended.

## Alternatives considered

- **Keep manual calls.** Thousands of approvals.
- **The `11-59/15` cron.** Four portions an hour: more than a week for the remaining Persons.

## Consequences

An idle firing costs one R2 read. A running one adds D1 reads and CPU to the shared invocation; independent promises isolate exceptions only (ADR 0238 6.1). Production CPU time and rows read per portion are not measured.

## Recovery and migration boundary

`stop` or a code revert ends it; nothing but the pass checkpoint and the run state is written. This record authorizes no production operation.

## Evidence

- **Implementation:** [PR #2239](https://github.com/vladimino/iptv-watchlist/pull/2239)
- **Dated verification:** not recorded
- **Uncertainty:** behaviour under production load

## Follow-ups

Remove the self-running path once the pass is no longer needed, if the owner prefers.
