# Events C2 switch: writer, reader and mutation path matrix (AIR-720, offline draft)

Status: **work in progress, offline L0/L1 only.** Read against `main` at `b8726e7` plus the AIR-720 wiring on this branch and proves nothing about production. It authorizes no switch, quiescence, import, flag, Task or data write. [ADR 0240 decision 8](../adr/0240-events-are-d1-owned-relational-facts.md) is the contract; this page records what the code actually does today so the wiring and the L3 plan are built from it, not from memory.

## Wiring state (this branch, offline)

Every writer, reader and mutation below now takes its route from the ONE Events authority marker (`src/event-authority.js`), read fresh per delivery: `r2`/not installed -> the unchanged legacy path, `d1` -> the delivered D1 adapter, unreadable or inconsistent marker -> nothing is delivered and nothing falls back to legacy. While the marker is `r2` (production today) the legacy behaviour is unchanged. The adapters are reached through the Worker bundle scope (`build.mjs`), not through ES imports.

Every legacy write to the R2 journal also takes a fresh precheck (`guardLegacyJournalWrite` in `src/worker.js`, `guardLegacyEventWrite` elsewhere). It is a precheck, not a transaction with the R2 put: after the switch the guarantee that no old invocation writes R2 is the C2 drain proof, and the D1 side is fenced inside the publisher's own batch.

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
| `GET /api/events` (`eventPage`) | merged reader (R2 plus 0057 index), archive rows hidden | `src/event-record-reader.js` only (`readEventFeed`, `readEventsAfter`); an unreadable marker or store answers the route's explicit 503; no legacy fallback |
| `POST /api/events/bootstrap` | legacy | to be retired with the switch |

## What is still unproven (named, not assumed)

1. Per-path **existing control and drain** (enable flag, admission control, pinned Workflow lifetime, owner/direct request refusal): not yet read from code for each row; the L3 plan needs this column filled from the code, not from this draft.
2. Real producer-builder byte, row and parameter bounds per family against current D1 limits; ADR 0240 decision 7 exceptional sealed staging only where an admitted payload provably exceeds them.
3. The offline end-to-end C2 rehearsal and its negative cases (ADR 0240 decision 8 proof obligations).
4. Whether any module still reads or writes `events/items/` outside the rows above (a full `grep` sweep is done for `src/` only, not for `scripts/`).

Next: wire one family at a time (call site -> `eventRoute` dispatch -> adapter), each inert while the marker is `r2`, each with a test that drives the real call site, not only the adapter.
