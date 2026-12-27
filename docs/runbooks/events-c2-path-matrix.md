# Events C2 switch: writer, reader and mutation path matrix (AIR-720, offline draft)

> **Stale since 27 December 2026:** the catalog poster writer rows and its cron mentioned below no longer exist ([ADR 0244 amendment](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md#amendment-2026-12-27-the-old-poster-writer-is-retired)). Skip those items; the rest of this page is unchanged.

Status: **work in progress, offline L0/L1 only.** Read against `main` at `b8726e7` plus the AIR-720 wiring on this branch and proves nothing about production. It authorizes no switch, quiescence, import, flag, Task or data write. [ADR 0240 decision 8](../adr/0240-events-are-d1-owned-relational-facts.md) is the contract; this page records what the code actually does today so the wiring and the L3 plan are built from it, not from memory.

## Wiring state (this branch, offline)

Every writer, reader and mutation below now takes its route from the ONE Events authority marker (`src/event-authority.js`), read fresh per delivery: `r2`/not installed -> the unchanged legacy path, `d1` -> the delivered D1 adapter, unreadable or inconsistent marker -> nothing is delivered and nothing falls back to legacy. While the marker is `r2` (production today) the legacy behaviour is unchanged. The adapters are reached through the Worker bundle scope (`build.mjs`), not through ES imports.

Every legacy write to the R2 journal also takes a fresh precheck (`legacyJournalEffect` (precheck plus in-flight bracket) in `src/worker.js`, `guardLegacyEventWrite` elsewhere). It is a precheck, not a transaction with the R2 put: after the switch the guarantee that no old invocation writes R2 is the C2 drain proof, and the D1 side is fenced inside the publisher's own batch.

## Writers (admission)

| Family | Call site | `d1` route | Test that drives the call site |
| --- | --- | --- | --- |
| EPG completion, Watchlist flush | `src/worker.js` `flushEpgEvent`, `flushWatchlistEvent`, `persistEvents` | `run-record-event-visibility-d1.js`, acknowledged in the same checkpoint batch (`runRecordSaveWith`) | `tests/worker-events-route.mjs` (route), `tests/run-record-event-visibility-d1.mjs` (adapter) |
| Ratings run-record | `src/worker.js` `writeRatingsEvent` (the carrier's one seam) | `writeRatingsEventD1` | `tests/worker-events-route.mjs`, `tests/ratings-event.mjs` |
| Letterboxd slot close and drainer | `src/letterboxd-sync.js` `closeSlot`, `deliverEvents` | shared publisher in the close batch; a carrier pending at the switch is published by the drainer with its delivered marker as witness | `tests/letterboxd-slot-event-route.mjs`, `tests/letterboxd-slot-close-d1-events.mjs` |
| Canonical Producer outcome | `src/canonical-producer-events.js` | `publishEvent` (already marker-routed) | existing tests |
| Catalog Enrichment tick, episode | `src/catalog-enrichment-store.js`, `src/catalog-enrichment-episode-d1.js` | `publishEvent` (already marker-routed) | existing tests |
| Predictions outbox | `src/enrichment.js` `auxFlushRow` | `prediction-event-visibility-d1.js` (`publishOutboxRow`), three attempts as before | `tests/prediction-event-visibility-d1.mjs` (adapter and wiring assertion) |
| Taste profile | `src/enrichment.js` `ensureTasteProfileEvent` | `taste-profile-event-d1.js` | `tests/taste-profile-event-d1.mjs` |
| Catalog posters (weekly) | `src/catalog-poster-weekly.js` `deliver`, handed the adapter by the cron call in `src/worker.js` | `deliverOwedPosterEvents` | `tests/catalog-poster-events-d1.mjs` |
| Discovery outbox and `report_failed` notice | `src/discovery-workflow.js` `deliverDiscoveryOutbox`, `deliverDiscoveryReportFailure` | `deliverDiscoveryOutboxD1`, `publishDiscoveryNoticeD1` (direct insert, owner direction 13(a)); the fault-ledger drain is off on `d1` | `tests/discovery-events-d1.mjs`, `tests/discovery-event-visibility-d1.mjs` |
| `started` / `unstarted` | `src/worker.js` `repeatStartedEvent`, `commitStartedMark` | `started-events-d1.js` (`commitMarkVisible`, `repeatMark`); an Events marker that cannot be read refuses with a retryable 503 BEFORE anything is committed | `tests/started-events-d1.mjs`, `tests/started.mjs` |
| Baseline bootstrap | `src/worker.js` `bootstrapEvents` | none, by design (retired by ADR 0240 decision 8) | n/a |

Non-batch-v2 Prediction runs still call `writeEvent` directly (`src/enrichment.js` 3814, 4291, 4342); the legacy runner is retired (ADR 0167), so these are legacy-only paths that fail closed after the switch (the precheck refuses them) and need no D1 form.

## Mutation paths

| Path | `d1` route |
| --- | --- |
| `enrichRecentRemovalRatings` (`src/worker.js`) | `enrichRecentRemovalRatingsD1`; best effort, no durable witness, so it is not run inside the window |
| `settleRemovalRefs` (`src/enrichment.js`) | `settleRemovalRefD1` per reference |
| `linkLegacyRemovalRefs` (`src/enrichment.js`) | does nothing off the legacy route (it scans `events/items/`); open `legacy` candidates need their disposition BEFORE the switch |
| Discovery report replacement, taste profile republish | single current version; not invoked in the window |

## Readers

| Reader | Before the switch | After |
| --- | --- | --- |
| `GET /api/events` (`eventPage`) | merged reader (R2 plus 0057 index), archive rows hidden | `src/event-record-reader.js` only (`readEventFeed`, `readEventsAfter`); marker not `d1` or an unreadable store answers the route's explicit 503; no R2 list, no merged cursor, no archived-payload GET (AIR-797) |
| `POST /api/events/bootstrap` | legacy one-shot `events/bootstrap.json` writer | retired (AIR-797): `{ok:true, retired:true}`, no R2 write; an unreadable Events marker is 503 |

## Existing control and drain per writer path (read from code)

The marker guard passes while the marker is `r2`; it refuses only after the switch. It does **not** quiesce anything inside the window, so each path needs its own control.

| # | Path | Existing control | Does not stop | In-flight bound | Drain |
| --- | --- | --- | --- | --- | --- |
| 1 | EPG run + flush, owner/MCP `epg_sync_*` | `epg_orchestration` `switchMode close` (blocks `ensureWorkflow`, `admit`, external gate) | `writeEvent` for `watchlist` has no step guard; `mode=external` still admits MCP/HTTP | step lease 5 min, sleeps up to 1 h | `flushEpgEvent`/`flushWatchlistEvent` at stage `complete` and `persistEvents`; drain BEFORE close |
| 2 | Letterboxd Sync slot close + `deliverEvents` | `letterboxd_sync_mode` `drain`, `close_admission`, `complete` (a return to `cloudflare` ends in a canary hold; `canary:none` is not callable), fence SQL on slot writes | Workflow `deliver` step has no epoch check | up to about 7 h (`nextDue - 5 min`) | `deliverEvents` (4 rows per call), from `ensure` and the Workflow |
| 3 | Letterboxd Ratings `reconcileEvent` | runs only inside a Sync slot (path 2 controls) | `pendingEvents` carrier (max 60, 24 h retry) delivered only by a later slot start | slot bound | none standalone; needs one more slot or an L3 disposition |
| 4 | Canonical Producer outcome | cron drain only after marker `open` and published EPG ready | no narrow off switch; `PRODUCER_DELIVERY_HOLD` is a code constant | `work` step 600 s, 5 retries | `drainOutcomes` (<= 8 rows per tick), hourly cron only |
| 5 | Prediction batch v2 outbox | runner lease 12 min, start claim 180 s, aux marker `closed` answers 503 | an external Task is the real admitter; `closed` also blocks the drain | not provable in repo | `auxDeliverPending` inside an authorized start, `auxFlushRow` from `prediction_complete`; drain BEFORE close |
| 6 | Taste profile | none | owner PUT only; same-version re-PUT retries the Event | one HTTP request | re-PUT of the current version |
| 7 | Catalog Enrichment episode (per-tick delivery retired by AIR-927) | `catalog_enrichment_control` (`POST /api/admin/settings/catalog-enrichment` pause) | `reconcile` still delivers owed episode Events while paused | step <= 2500 statements | `deliverEpisodes` via `deliverOwed` |
| 8 | Poster weekly | none (cron `24 3 * * *` only) | always delivers owed outbox first | <= 5 batches x 10 | `deliver`, via `run` only |
| 9 | Discovery outbox, `report_failed`, fault ledgers | admission gate `held`/cutover held | hourly `:00` close writes a report or notice regardless of admission | `STEP_CAP` 160, wall time not provable | `deliverDiscoveryOutbox`, `deliverDiscoveryReportFaults`, `deliverPendingDiscoveryReports` |
| 10 | started/unstarted | `started_authority.writes='held'` answers 503 | a request already past the re-check; held also refuses `lastEvent` replay | one HTTP request | per-film same-state re-POST; drain BEFORE hold |
| 11 | removal mutations | reachable only via Ratings removal phase (Sync slot) or owner `/api/enrichment/ratings/backfill` | backfill route has no gate; scan has no durable witness | slot or one request | none; do not run in the window |

### Unlisted R2-journal writers

- `POST /api/events/bootstrap` (`bootstrapEvents`): retired by AIR-797 (no `events/bootstrap.json` write). Writers of `events/items/` and `events/pub/` remain until their own retirement cards.
- Non-batch-v2 Prediction `writeEvent` calls (`src/enrichment.js` progress, completion paths): retired v5 path (ADR 0167), fail closed after the switch.
- `scripts/` sweep: the history-import operator writes D1 only and never writes R2. The dormant Discovery ledger drain operator `scripts/discovery-ledger-drain-production.mjs --ledger-drain` is the one production script that may write the existing journal keys, and only by invoking the Worker's own bounded `deliverDiscoveryReportFaults` before `T0` under its own GO. Other scripts read or are local fixtures.

### Gaps that need an L3 minimal temporary change or disposition

Discovery hourly report/notice (no off switch); Taste profile and Poster weekly (no control; the cron is removable only by a deploy edit); Catalog Enrichment tick delivery (continues while paused); Letterboxd Sync Workflow `deliver` step (unfenced by epoch); Ratings `pendingEvents` carrier (no standalone drain); in-flight lifetime for cron, `waitUntil`, HTTP and Workflow step wall time is not provable from the repo. These feed the C2 runbook as explicit holdpoints, not as assumptions.

## What is still unproven (named, not assumed)

1. Real producer-builder byte, row and parameter bounds per family against current D1 limits; ADR 0240 decision 7 exceptional sealed staging only where an admitted payload provably exceeds them.
2. The offline end-to-end C2 rehearsal and its negative cases (ADR 0240 decision 8 proof obligations).

Next: wire one family at a time (call site -> `eventRoute` dispatch -> adapter), each inert while the marker is `r2`, each with a test that drives the real call site, not only the adapter.
