# ADR 0299: An owner-started Person search parity pass advances itself on the existing two-minute tick

**Status:** Accepted  
**Original decision date:** 2026-12-25 (Product Owner: «принимаю ADR 0299»; accepted as written)  
**Recorded at:** 2026-12-25  
**Approval source:** [Product Owner decision in chat, 2026-12-25, relayed on PR 2239](https://github.com/vladimino/iptv-watchlist/pull/2239#issuecomment-8061194975)  
**Related work:** [AIR-980](https://trello.com/c/hWC41MdJ), [PR #2239](https://github.com/vladimino/iptv-watchlist/pull/2239)  
**Supersedes:** None. It qualifies [ADR 0174](0174-discovery-only-fast-recovery-cron.md) and [ADR 0259](0259-catalog-enrichment-fast-recovery-on-the-existing-two-minute-tick.md) (a further participant of the two-minute firing), [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) section 6.1 (the shared invocation budget) and [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 9 (one owner GO covers one started run).  
**Superseded by:** None

## Context

The parity pass of the Person search index ([ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md)) advances only by owner-operator calls, each approved by a person. About 243 000 Persons at a few hundred per call cannot be verified that way.

## Decision

One owner `start` call (`confirmGo` and the expect pins) lets the existing `1-59/2 * * * *` firing continue the parity pass: one portion per firing, its own promise and catch, a lease in a private R2 object, a pause from 15:30 to 17:30 UTC, and permanent stop conditions ([runbook](../runbooks/person-search-index-backfill.md#self-running-parity-pass-air-980)). It runs `parity` only: no index write, no `apply`, no `open_marker`. No new cron, Scheduled Task, flag or migration. The `start` call is the operation-specific GO of ADR 0270 decision 9 for the reads of that run. It is not a general licence to run other operators unattended.

## Alternatives considered

- **Keep manual calls.** Thousands of approvals.
- **The `11-59/15` cron.** Four portions an hour: more than a week for the remaining Persons.

## Consequences

An idle firing costs one R2 read. A running one adds D1 reads and CPU to the shared invocation; independent promises isolate exceptions only (ADR 0238 6.1). Offline, through the bundled Worker with all three other participants eligible (`tests/canonical-producer-combined-tick.mjs`): a portion of 5 pages with its settle gave a firing of 93 D1 statements and 13 R2 operations in total, and the dearest shape measured (settle, 4 moved ranges, settle) 69 and 13 with the others mostly idle, both far under the 10,000 D1 queries of one invocation on Workers Paid ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/), read 2026-12-25). Production CPU time, rows read per portion and behaviour against production D1 latency are not measured.

## Recovery and migration boundary

`stop` or a code revert ends it; nothing but the pass checkpoint and the run state is written. This record authorizes no production operation.

## Evidence

- **Implementation:** [PR #2239](https://github.com/vladimino/iptv-watchlist/pull/2239)
- **Dated verification:** not recorded
- **Uncertainty:** behaviour under production load

## Follow-ups

Remove the self-running path once the pass is no longer needed, if the owner prefers.
