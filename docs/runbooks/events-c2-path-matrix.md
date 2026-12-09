# Events C2 switch: writer, reader and mutation path matrix (AIR-720, offline draft)

Status: **work in progress, offline L0/L1 only.** It is a reading of `main` at `b8726e7` and proves nothing about production. It authorizes no switch, quiescence, import, flag, Task or data write. [ADR 0240 decision 8](../adr/0240-events-are-d1-owned-relational-facts.md) is the contract; this page records what the code actually does today so the wiring and the L3 plan are built from it, not from memory.

## Finding 1: the Worker is not wired to the Events authority

`src/worker.js` imports none of `event-authority.js`, `event-record-store.js` or `event-record-reader.js`. Its writers still call the local legacy `writeEvent` (R2 `events/items/`), and `GET /api/events` still serves `readMergedEventPage` (legacy R2 plus 0057 index). The delivered D1 adapters below are inert: nothing outside their own tests calls them.

## Writers (admission)

| Family | Legacy call site (today) | D1 adapter (delivered, inert) | Marker dispatch in the call site today |
| --- | --- | --- | --- |
| EPG completion, Watchlist flush | `src/worker.js` `persistEvents`, `flushEpgEvent`, `flushWatchlistEvent`, completion at 1737-1741, 2547, 2614-2615, 2791 | `src/run-record-event-visibility-d1.js` | none (adapter not imported) |
| Ratings run-record reconcile | `src/letterboxd-ratings.js` `reconcileEvent` (169, 213, 235, 270) | `src/run-record-event-visibility-d1.js` | none |
| Letterboxd slot close and drainer | `src/letterboxd-sync.js` `putEvent` / `deliverEvents` (328-358; called at 696 and 877) | shared `planEventInsert` through the `d1Events` port | none: `d1Events` is accepted but no caller passes it |
| Canonical Producer outcome | `src/canonical-producer-events.js` drain (245-259) | `publishEvent` in the same file | **yes**: `eventRoute(readEventAuthority)` and `guardLegacyEventWrite` before each R2 put |
| Catalog Enrichment tick, episode | `src/catalog-enrichment-store.js` (709-731), `src/catalog-enrichment-episode-d1.js` (164, 218) | `publishEvent` | **yes** |
| Predictions (batch v2 outbox, stop/partial) | `src/enrichment.js` `auxFlushRow` (1097-1138), `parkAndFlushRunEvent`; direct `writeEvent` at 3814, 4291, 4342 for non-batch runs | `src/prediction-event-visibility-d1.js` | none |
| Taste profile | `src/enrichment.js` `ensureTasteProfileEvent` (81-93), `publishProfile` (102-138) | `src/taste-profile-event-d1.js` | none |
| Catalog posters (weekly) | `src/catalog-poster-weekly.js` `eventKey` and its legacy deliver | `src/catalog-poster-events-d1.js` | none (adapter not imported) |
| Discovery notice, ordinary, `report_failed`, provisional | `src/discovery*.js`, fault ledgers `discovery-report-faults*.json` | `src/discovery-event-visibility-d1.js`, `src/discovery-authority.js` witness (2689) | none |
| `started` / `unstarted` (owner and direct) | `src/worker.js` 1307-1332 | `src/started-events-d1.js` | none |
| Baseline bootstrap | `src/worker.js` `bootstrapEvents` (1261), `POST /api/events/bootstrap` (3046) | none, by design (ADR 0240 decision 8 supersedes ADR 0230 bootstrap) | n/a: legacy-only, to be retired |

## Mutation paths

| Path | Legacy site | D1 route | Note |
| --- | --- | --- | --- |
| `enrichRecentRemovalRatings` | `src/worker.js` 1069-1097 (best effort, iterates newest R2 objects of a rating snapshot) | `src/event-reference-d1.js` / lifecycle mutation of `event-record-store.js` | no durable witness; not run in the window (decision 8 H2 step 2) |
| `linkLegacyRemovalRefs` | `src/enrichment.js` 646, called from `src/letterboxd-ratings.js` 460 | `src/event-reference-d1.js` | needs its legacy obligations settled or listed (AIR-791 coordination note) |
| Discovery report replacement | `src/discovery*.js` | `src/discovery-event-visibility-d1.js` | single current version; not invoked in the window |
| Taste profile republish | `src/enrichment.js` `publishProfile` | `src/taste-profile-event-d1.js` | single current version; not invoked in the window |

## Readers

| Reader | Today | After the switch |
| --- | --- | --- |
| `GET /api/events` | `src/worker.js` 1251-1259: `readMergedEventPage` when `env.DB`, else `legacyEventPage` | `src/event-record-reader.js` only; legacy reader off; D1 failure is an explicit degraded answer, never a fallback |
| `POST /api/events/bootstrap` | writes `events/bootstrap.json` | retired |
| Monitor | `src/event-publication.js` `readPublicationMonitorFacts` | must stay unaffected (acceptance item) |

## What is still unproven (named, not assumed)

1. Per-path **existing control and drain** (enable flag, admission control, pinned Workflow lifetime, owner/direct request refusal): not yet read from code for each row; the L3 plan needs this column filled from the code, not from this draft.
2. Real producer-builder byte, row and parameter bounds per family against current D1 limits; ADR 0240 decision 7 exceptional sealed staging only where an admitted payload provably exceeds them.
3. The offline end-to-end C2 rehearsal and its negative cases (ADR 0240 decision 8 proof obligations).
4. Whether any module still reads or writes `events/items/` outside the rows above (a full `grep` sweep is done for `src/` only, not for `scripts/`).

Next: wire one family at a time (call site -> `eventRoute` dispatch -> adapter), each inert while the marker is `r2`, each with a test that drives the real call site, not only the adapter.
