# AIR-751: busy under a live lease waited for the hour boundary

Date: 4 December 2026 (UTC). Offline code analysis and an offline regression. No production read or write was made in this session.

## Observation (from the card, L0 read on 2 December 2026)

Four `busy` waits followed a chunk attempt killed by the platform (`Worker exceeded memory limit`). Three slept about one lease term (48–75 s). One (`chunk-54-1`) slept until the hour boundary (about 32 minutes).

## Cause found in code (`src/discovery.js`, `advanceDiscovery`)

- On a live lease the chunk returned `busyOutcome(current, trace, health.leaseExpiresAt)`.
- `continuationHealth` sets `leaseExpiresAt` only for a record whose `stage` is `running`; for any other stage it is `null`.
- `busyOutcome` replaces a missing deadline with the hourly gate (`nextCatchUpAt()`).
- A hop killed after it took the lease but before it opened the record leaves a settled record under a live lease. The platform retry of the same step then returned an hourly deadline. A hop killed after the record was opened leaves a `running` record and returns the lease expiry. This fits three short waits and one hour-long wait.

## Fix

The deadline of a `lease_live` busy is the lease row's own `expiresAt`, with the health value kept first. Owner CAS, revalidation, recovery (AIR-744, ADR 0235), EPG priority, generation checks and the other busy branches are unchanged.

## Limits of the evidence

The cause is **not** confirmed against the stored Workflow step output of `chunk-54-1` / `busy-55-1`: that output was not retrieved here. The ordering "killed before the record was opened" for that attempt is the hypothesis that fits the code and the wait lengths. Production acceptance needs the natural-run check from the card on the delivered version.

## Offline regression

`tests/continuation-diagnostics.mjs` case 2: a live lease of another hop under a settled (`paused`) record now asserts `discovery.nextCatchUpAt` equals the lease expiry. The assertion fails without the change. `npm run test:all` and `npm run build` pass locally. A full SQLite-D1 chunk + Workflow + recovery regression with the negative cases from the card is **not** part of this change.
