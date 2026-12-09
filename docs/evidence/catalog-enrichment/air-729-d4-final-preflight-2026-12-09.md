# AIR-729 D4: final bounded read-only preflight and GO envelope proposal (9 Dec 2026)

Dated evidence, not runtime authority. Every production read below was a SELECT or GET (`rows_written` 0, no batch sent); nothing was written, applied, run, rolled over or changed. This document is **not** an activation GO: the `off → require` flip needs a separate, exact owner GO, and the pins below must be re-read immediately before it.

## Operational interpretation (owner direction, Controller comment of 9 Dec 2026 22:30 UTC)

The D4 task is to exclude **actually** incompatible serving and active writers, not to prove that Cloudflare can never select an incompatible version in the future. Accordingly:

- Evidence is the unbroken, evidenced run of compatible deployments from D3 to the serving pin, the six-status inventory of the writer Workflows, and the executing code's own recorded witness attributed to the live instance and lease. Provider UUID namespaces (Workflow `version_id`, Worker version, deployment) are still never equated.
- A theoretical all-possible-resume-version proof, further platform research, another witness or heartbeat, new architecture and tests for imaginary paths are not required. Only a real incompatible or unknown active writer, or an actual operational inconsistency, blocks.
- The cron interval is measured from the unbroken compatible serving floor and is not restarted by every compatible forward deploy.

## Deployment ancestry from D3 (Controller read, 22:29 UTC)

The Cloudflare deployment list from D3 (8 Dec 15:10:21 UTC, Worker `8a7c9d5d`, #1364) to 9 Dec 22:29:25 UTC holds 26 deployments (one page), each a unique Worker version at 100 %, source `wrangler`, no rollback and no traffic split; the 25 later deployment annotations match commits in the current `main` ancestry (GitHub compare D3...`b8726e73`: ahead 45, behind 0). No evidence of pre-D3 code returning.

## Reads of this executor (22:32-22:33 UTC)

| Item | Result |
| --- | --- |
| Serving Worker | deployment `7a749a3d-ea68-47de-bdde-2f8691e5e2f6`, version `f71db0b6-98a0-4671-bd0b-3902c7051cb0`, 100 %, `created_on` 22:26:35 UTC, #1416 (`b8726e73`), `main` HEAD; ahead 45 / behind 0 of D3 `7504cc36` |
| Previous deployments | `c8f7c484` (21:55:24 UTC, #1422, which added the C1 witness), `753efa6f` (21:43:31 UTC, #1419): each unique at 100 % |
| D4 `--status` (22:32:52 UTC) | schema v72, 24/24 pinned definitions (missing and mismatched empty), control mode `enforce`, control revision 2, gate `off`, gate revision 1, `requireDecision` `ready`, rollback `already_off` |
| Full chain (22:33:00 UTC) | `d1-migration-window-production.mjs --target iptv --window v71 --status`: `chain.verified` true, `missing`, `changed`, `extra`, `early` empty, accepted alternate `table:canonical_producer_chain` |
| Inventory, all seven statuses (22:32:40 UTC) | Catalog Enrichment: one `running`, `ce-00000128`, Workflow version `34980f24-e09e-4e9b-9902-8334724a04b1`, created 22:32:36 UTC. Producer: none nonterminal; one `errored` instance `pw_21521c01_21` (17 Nov, terminal, accepted by the Controller as closed). EPG: none. Every `total_count` equals the returned count |
| C1 witness | run record `ce-00000128`, `phase` `running`, no `successor`, witness `f71db0b6-98a0-4671-bd0b-3902c7051cb0`, round 0 at 22:32:38 UTC: the serving version, recorded by the executing instance before its writing step |
| C1 writing lease | `lease-ce-00000128-0`, `lease_until` 22:37:40 UTC: the same instance, no overlap |
| EPG | mode `cloudflare`, phase `done`, owner `epg_20261209_1` finished, no live instance, no lease (read 22:05 UTC; the inventory above repeats it empty) |
| Producer | no live instance; the errored one has no live chain lease (Controller read) |
| Deploys on `main` | the latest `CI/CD` run (`b8726e73`) completed with success; no queued or in-progress run |

Preceding natural instances `ce-00000124`, `ce-00000125` (Controller observation at first execution) and `ce-00000127` recorded their own witness and matched their leases; this is not a search for a pattern but the ordinary record the delivered code writes. The witness of each new instance is the serving version of its start, and each executed step re-checks it before its first effect.

## Recovery evidence from the existing tests (offline, no new proof project)

Run on this checkout: `tests/film-enrichment-d4-gate-flip.mjs` and `tests/film-enrichment-d3-measured-writer.mjs` pass.

- **Atomic refusal.** Under `require` an old-code applied UPDATE without a measurement, in one batch with its film effect, is rejected whole (`canonical_receipt_measure_required`), the receipt stays pending and no effect of that batch commits (`film-enrichment-d4-gate-flip.mjs`, the in-flight old-code case). Measured (zero vector included), settled and unscoped writers still commit.
- **Recovery.** A refused unit leaves a pending receipt that the existing reconcile paths process: pending to `unknown` (`atomic_mark_missing`) and then exact settle through both reconcile paths and the pre-0063 capability fallback (`film-enrichment-d3-measured-writer.mjs`, section 9; `film-enrichment-d1-measurement.mjs`, section 4 and 6). Replay of the same event writes no second receipt (`film-enrichment-d3-measured-writer.mjs`, replay case).
- **Rollback.** `require → off` rewrites nothing; the legacy batch commits again and receipts written meanwhile keep their classification (`film-enrichment-d4-gate-flip.mjs`).

Limit: these prove the data refusal and the reconcile recovery offline. They do not prove that an old unit exists or does not exist in production; that is what the inventory and the witness are for.

## Residual risk (recorded, not a blocker)

The provider documents no resume-version selection contract for an existing Workflow instance, and there is no automatic rollback. The executing instance records its own Worker version before every writing step and backs off when it cannot be confirmed; a deployment change or an unknown witness is a stop condition of the GO.

## GO envelope proposal (for the owner; no GO exists)

| Item | Value (re-read immediately before the statement) |
| --- | --- |
| Operation / target | `off → require` on `film_metadata_provenance_control.measure_gate`, target `iptv` |
| Command | `node scripts/measure-gate-production.mjs --set-gate require --target iptv --confirm set-gate --expect-schema-version 72 --expect-mode enforce --expect-revision 2 --expect-gate-revision 1 --operator <unique token named by the owner>` |
| Expected after | gate `require`, `measure_gate_revision` 2, `revision` 3, mode `enforce` unchanged |
| Pinned serving | deployment `7a749a3d-ea68-47de-bdde-2f8691e5e2f6`, version `f71db0b6-98a0-4671-bd0b-3902c7051cb0`, commit `b8726e73`, `created_on` 2026-12-09T22:26:35Z (replace by the live pin if a compatible deploy lands before the GO) |
| Operator commit | `2763ea3f` (#1405), contained in `main` |
| Live recheck | pins, deployment, all seven statuses of the three writer Workflows, C1 witness and lease attribution, EPG mode and lease kind, `--status` `ready` 24/24, full chain on the v71 window, no queued or in-progress deploy, owner attestation that no offline operator (`scripts/d1-backfill.mjs`, `scripts/offline-import.mjs`) runs |
| Stop | any typed refusal; a changed pin or a deployment other than the pinned one (a compatible forward deploy is re-pinned, not ignored); a split or unproved deployment; an unknown or mismatched C1 witness, a second writing instance or a live `successor`; a live `external` EPG step lease; an unreadable state; a proven partial-effect risk. `write_uncertain` is read back by the Controller and the owner decides; nothing is repeated |
| Rollback | separate owner GO, gate first: `--set-gate off` with the then-live pins; code rolls back only afterwards and only to a 0072-compatible version (#1364 or later) |
| Not authorized | any other production change, a forced handover or rollover, a pause of D6 (AIR-814), a migration, a flag, Task or Access change |
