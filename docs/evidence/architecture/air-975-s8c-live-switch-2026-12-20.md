# AIR-975 S8c: live Producer switch (wiring; H2/H3 after deploy)

20 Dec 2026. Owner operation GO 14:31 Madrid. Offline wiring on the real migration chain plus a read-only H1 preflight. No production write, flag change, Scheduled Task, Access change, forced Producer run, retry, reset or Watchlist edit. This page is not H2 (deployed artifact equals merge head) and not H3 (natural owed sample).

Card: https://trello.com/c/N5U8HWb9. Builds on [inert ordinary-plan-to-owed](air-975-s8c-inert-ordinary-plan-to-owed-2026-12-20.md), [inert owed-gate wiring](air-975-s8c-inert-owed-wiring-2026-12-20.md) and the [AIR-954 gate package](air-954-s8c-producer-switch-gate-2026-12-16.md). Operating contract: [owed admission runbook](../../runbooks/canonical-producer-owed-admission.md). Inert merges already on `main`: `1a7d32a3` / `a4fe12c6`.

## H1 preflight (read-only, ~14:32–14:40 Madrid / 13:32–13:40 UTC)

Authorized Cloudflare Workers/D1/Workflows reads. No IPTV MCP in the session; no `cloudflared`. No Access AUDs recorded.

| Read | Observed |
| --- | --- |
| `main` | `539e8950` at the H1 instant (inert ancestors `1a7d32a3`, `a4fe12c6`). Later `origin/main` moved to `383d9804` (AIR-935 title policy) before this wiring branch. |
| Worker `iptv` | version `f2957d4f-6780-48a5-b196-bf6f62aeaee8` (#1548), deployed 2026-12-20T13:27:36Z (14:27 Madrid), message AIR-903 Finds GET. Contains the inert wiring. |
| EPG authority | `d1` / `open`, generation 543, programme `933bc87b-860d-4467-bff4-bd2c5ca7f158` |
| Film/Person authority | `d1` / `open`, generation 2 |
| Watchlist membership | marker `sync`, generation 1 |
| Schema | 86 |
| Producer chain | `complete`, epoch 18, instance `pw_42c1a124_18`, `stopped_by` null, `identity_restarts` 1, revision 142, lease expired 11:07:30Z, updated 11:02:30Z, `progress_pass` 1. No pending/active/released chains. |
| Pass | `run_key` `epg:933bc87b-860d-4467-bff4-bd2c5ca7f158:543`, `pass_no` 1, `pass_state` `passed`, `applied_generation` set |
| Workflow instances | `pw_42c1a124_18` complete 11:01:44–11:02:30Z (12:01–12:02 Madrid); listed instances complete; no live old writer |
| Open `film_facts` | 0 |
| `receipt_state_conflict` rows | 0 |
| Flags | no S8c flag. `AVAILABILITY_SOURCE_REFS=on`, `MONITOR=off`, `PREDICTION_DB_REQUIRED=on`, `RATINGS_DB_REQUIRED=on`. Unchanged. |
| `PRODUCER_DELIVERY_HOLD` | `false` in code |

H0 (a naturally completed pass) held: generation 543 pass 1 `passed`. H1 held: no live Producer instance of the old writer.

## Wiring (this delivery)

- `runProducerWorkflow` imports `composeOwedPass` / `owedRetryBindings`. `beforePassComplete` is `composeOwedPass` (receipt drain then the owed gate) plus `retainOwn`, `listed=watchlistSourceIds(snap.watchlist, snap.members)`, meter bound to the instance. `applyOptions.requireExisting: true` on the live pass.
- `drainEpgReceipts` stamps `requireExisting` on `reconcileEpgRun`.
- `retryEpgProducerResultsFenced` spreads `owedRetryBindings` (`beforeDue`, `retainOwn`) and `applyOptions.requireExisting`.
- Worker bundle: `CanonicalProducerAdmissionHandoff` then `CanonicalProducerOwedStage` after the workflow; workflow preamble thunks the two helpers (owed-stage must follow workflow because it needs `drainEpgReceipts` / `movieOf`; handoff thunks `DiscoveryUnifiedAdmission.reconcileDiscoveryMovie`).
- Default `applyEpgUnits` still mints unless the caller stamps; the live Producer path always stamps. Worker, Discovery sweep and driver still do not import the stage.

No schema, flag, Task, Access, forced run or Watchlist edit.

## Out of this delivery

H2: merge, exact-head CI, deploy; deployed Worker version equals the merge head. H3: natural owed sample on a later published generation, or `Верификация` if none appears. Do not force a Producer pass to clear the card.
