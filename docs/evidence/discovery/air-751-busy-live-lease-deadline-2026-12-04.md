# AIR-751: busy under a live lease waited for the hour boundary

Date: 4 December 2026 (UTC). Code analysis, a read-only production confirmation (L0: Workflow instance step history through the Cloudflare API) and an offline regression. No production write was made.

## Observation (from the card, L0 read on 2 December 2026)

Four `busy` waits followed a chunk attempt killed by the platform (`Worker exceeded memory limit`). Three slept about one lease term (48–75 s). One (`chunk-54-1`) slept until the hour boundary (about 32 minutes).

## Cause found in code (`src/discovery.js`, `advanceDiscovery`)

- On a live lease the chunk returned `busyOutcome(current, trace, health.leaseExpiresAt)`.
- `continuationHealth` sets `leaseExpiresAt` only for a record whose `stage` is `running`; for any other stage it is `null`.
- `busyOutcome` replaces a missing deadline with the hourly gate (`nextCatchUpAt()`).
- A hop killed after it took the lease but before it opened the record leaves a settled record under a live lease. The platform retry of the same step then returned an hourly deadline. A hop killed after the record was opened leaves a `running` record and returns the lease expiry. This fits three short waits and one hour-long wait.

## Fix

The deadline of a `lease_live` busy is the lease row's own `expiresAt`, with the health value kept first. Owner CAS, revalidation, recovery (AIR-744, ADR 0235), EPG priority, generation checks and the other busy branches are unchanged.

## Production confirmation (L0, 4 December 2026)

Step history of Workflow `iptv-discovery`, programme run `8c077be2…`, read with the Cloudflare API (GET instance, retention still held it). Times UTC. Only step names, attempt times, `until` and the stored record stage were taken; Worker logs carry no `busy` branch line, so the step output is the only source.

| Step | Attempts | Record stage in the chunk output | `until` | Slept |
|---|---|---|---|---|
| `_8` `chunk-7-1` | 18:17:12 killed (memory), 18:18:07 ok | `running` | 18:19:27 (lease expiry) | 75 s |
| `_8` `chunk-23-1` | 18:21:28 killed (memory), 18:22:20 ok | `running` | 18:23:12 | 48 s |
| `_9` `chunk-22-1` | 19:05:09 and 19:05:21 killed, 19:06:28 ok | `running` | 19:07:36 | 64 s |
| `_8` `chunk-54-1` | 18:27:20 killed (memory) after 4 s, 18:27:34 ok | **`paused`** (`at` 18:27:15, hop `2ac7b39f`) | **19:00:00 (hour gate)** | 32 min |

The one long wait is the only case where the retry met a settled record under the live lease of the killed attempt: the first attempt died 4 s after start, before it opened the record as `running`. This is the cause described above, now confirmed from the stored step output. The stored `until` of the long wait is exactly the hourly gate that `busyOutcome` falls back to.

## Limits of the evidence

Four events of one run on one day. The lease row itself was not read (it has expired); that the lease was live at 18:27:34 follows from the `busy` outcome of the `lease_live` branch and the retry 10 s after the kill. Production acceptance still needs the natural-run check from the card on the delivered version.

## Offline regression

`tests/continuation-diagnostics.mjs` case 2: a live lease of another hop under a settled (`paused`) record now asserts `discovery.nextCatchUpAt` equals the lease expiry. The assertion fails without the change. `npm run test:all` and `npm run build` pass locally. A full SQLite-D1 chunk + Workflow + recovery regression with the negative cases from the card is **not** part of this change.
