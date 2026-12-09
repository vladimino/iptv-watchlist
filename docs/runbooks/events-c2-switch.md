# Events C2: quiescence window, final fenced parity pass and the single authority switch (L3 plan)

Prepared by [AIR-720](https://trello.com/c/yO6f8omz) under [ADR 0240](../adr/0240-events-d1-native-record-and-authority.md) decision 8. **Prepared, not executed.** Every step below that writes (quiescence, drain, holds, final pass writes, the marker switch, resume) needs the owner's operation-specific L3 approval of this plan. Nothing here is authorized by the delivering pull request. Read the present state live before each step; the values in this file are contracts, not current facts.

Companion documents: [path matrix](events-c2-path-matrix.md) (every writer, mutation and reader with its control and drain), [history import runbook](events-history-import.md) (tool pins and commands), [offline rehearsal](../evidence/events/air-720-events-c2-rehearsal-2026-12-09.md).

## What the code already does (delivered, inert while the marker is `r2`)

Each writer family dispatches on the fresh `event_authority` marker (`eventRoute`): `r2` keeps the legacy R2 journal, `d1` publishes through the shared D1 publisher, an unreadable marker fails closed (no write, no fallback). `GET /api/events` serves the D1 reader only after the switch. A legacy write that races the switch is refused by `guardLegacyEventWrite` (fresh precheck) or by the legacy batch fence inside one D1 batch. The marker is one way (`r2` -> `d1`, generation 0 -> 1).

The marker guard does **not** quiesce anything inside the window while it says `r2`. Each path needs its own control (matrix, "Existing control and drain per writer path").

## Holdpoints (the owner approves each; stop at the first that fails)

**H-0 Preflight (read only).** Live: schema version, marker row (`r2`, generation 0), import manifest counts, the latest complete pass and its kind, open exceptions, removal-link candidates, EPG/Letterboxd/Discovery/Catalog Enrichment/Prediction run and lease state, pending marks (`run.epgEventPending`, `watchlistEventPending`, aux outbox, poster outbox, Discovery outbox, slot carriers). Abort here if any obligation is open that no step below can drain.

**H-1 Drain, then close admission (order matters).** Drain BEFORE closing for paths whose close blocks their own drain: EPG (`switchMode close` blocks the owner step that flushes), Prediction aux (`closed` blocks `auxDeliverPending`), started (`held` refuses `lastEvent` replay). Then, per path:

| Path | Control for the window | Stated gap, resolved by an explicit disposition in the L3 plan |
| --- | --- | --- |
| EPG, owner/MCP `epg_sync_*` | `epg_orchestration` `switchMode close`; proof is `switchMode complete` (lease not live, instance ended, no seal) | `watchlist` `writeEvent` has no step guard; wait for the 5 min lease |
| Letterboxd Sync + Ratings | `letterboxd_sync_mode` close with `canary:none`; no new slot is claimed; `deliverEvents` drains | Workflow `deliver` has no epoch check; a slot instance lives up to about 7 h: schedule the window so no slot is open; a Ratings `pendingEvents` carrier needs one more slot or an owner disposition |
| Canonical Producer outcomes | `drainOutcomes` on the hourly cron; confirm the outcome outbox is empty | no narrow off switch (`PRODUCER_DELIVERY_HOLD` is a deploy) |
| Prediction batch v2 | no runner lease, aux outbox empty, then aux `closed` | external Task is the admitter: confirm none is running |
| Taste profile | none; owner PUT only: do not PUT; re-PUT current version to deliver an owed Event first | one HTTP request |
| Catalog Enrichment | `catalog_enrichment_control` paused; confirm tick outbox empty (`reconcile` still delivers while paused) | step bound not provable |
| Poster weekly | none; the cron is `24 3 * * *`: schedule the window away from 03:24 UTC, outbox empty | cron removal is a deploy edit |
| Discovery | admission `held`; Discovery outbox, report-failure and fault ledgers empty | the hourly `:00` close writes a report or notice regardless: schedule the window between two hourly closes and confirm none in flight |
| started/unstarted | `started_authority.writes='held'` after the drain | one request already past the re-check |
| Removal mutations, `POST /api/events/bootstrap` | not run in the window | backfill route has no gate: nobody calls it |

The in-flight lifetime of a cron, `waitUntil`, HTTP request or Workflow step is **not provable from the repository** (only the EPG lease of 5 min and the Letterboxd instance bound of about 7 h are). The plan therefore waits the longest provable bound and then proves quiescence by observation (H-2), never by assumption.

**H-2 Prove quiescence.** The legacy journal head is unchanged for the full observation interval chosen in the plan (at least the longest provable bound above) AND every pending mark above is empty. A listing that shows a new key voids the interval; restart it after finding the writer.

**H-3 Final fenced pass.** Under the import runbook's pinned tool: a `final` listing pass over the complete `events/items/` listing, read and apply of anything new (expected: nothing new, changed or absent after the AIR-795 stable pass), `verifyParity` computed against exactly that pass, `switchReadiness` with the removal-link assessment must report `accepted: true`. Stop on any open exception, unaccounted key, parity mismatch, abandoned or newer attempt, or an unassessed removal-link queue.

**H-4 The one switch.** Exactly one statement under the recorded GO: `UPDATE event_authority SET mode='d1', generation=1, switched_at=<now> WHERE id=1` with its fence/assert. Then read the marker back (mode `d1`, generation 1). **Lost reply:** never re-run blindly; read the marker. `d1` at generation 1 means it happened. A re-run is refused by the chain guard and changes nothing.

**H-5 Verify and resume.** Read `GET /api/events` (head, a page, a catch-up above and below head) against the pre-switch listing; publish one live Event through an authorized writer and read it back with its `seq`; confirm legacy writers refuse (`event_authority_d1`) and nothing wrote `events/items/` or `events/pub/` after the switch time. Then reopen admission in the reverse order of H-1. Natural acceptance (one Event of each family published through D1 by its ordinary run) is observed from authorized live sources and recorded in evidence; do not run a producer just to clear it.

## Abort and recovery

- **Before H-4** the window is safely abortable: release the holds in reverse order. Archive rows stay invisible while the marker is `r2`; the legacy journal remains the only history and nothing user visible changed.
- **After H-4** there is no way back (the marker is terminal). A defect is a **forward fix** on the D1 route. Code rollback does not revert D1 data or the marker.

## Not authorized by this document

No quiescence, close, hold, drain, retry, lease reset, import pass, marker switch, flag, Task, Access change, migration, deletion or backfill. Retirement of `events/items/` and `events/pub/` writers, `bootstrapEvents` and the legacy reader follows the switch in its own owner-approved step (ADR 0240 decision 10).
