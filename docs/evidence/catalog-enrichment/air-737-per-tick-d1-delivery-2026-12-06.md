# AIR-737 slice (a): Catalog Enrichment per-tick delivery on the D1 route (offline, 6 Dec 2026)

Scope: [AIR-737](https://trello.com/c/mByDjKR4) slice (a), independent of the episode redesign (slice (b), pending an owner direction and an Accepted ADR) and of the held AIR-738. Offline only: no migration was applied, no flag, Task or production write.

Changed: `src/catalog-enrichment-store.js` (`deliverTicks`, `dueQuery`, `tickEventInput`), `src/catalog-enrichment-workflow.js` (`reconcile`), and the inert `migrations/0066_catalog_enrichment_tick_pending_due.sql` (not applied). Proof: `tests/catalog-enrichment-d1-delivery.mjs` (real migrations through 0062 on scratch sqlite, the real publisher `src/event-record-store.js`, the real marker `src/event-authority.js`).

What the test proves:

| Case | Result |
| --- | --- |
| Authority `d1`, no R2 bucket | both terminal ticks become `live` `catalog_enrichment` Events with the stable id and the frozen end time; `delivered_at` and the attempt counter move in the same batch; a `started` row is untouched; a legacy `pub_mode` row publishes without the `pub` marker |
| Lost acknowledgement (replay) | the marker is reset by SQL and the row delivered again: exact replay, one row, the same `seq`, the tick marked delivered |
| Lost reply of the atomic batch | the D1 binding commits the publication batch and then throws: the durable marker readback reports delivered, one Event, one attempt; the next pass takes nothing and no second batch runs |
| Same id, different body | identity conflict: the stored Event is untouched, one attempt counted, row not delivered |
| Authority `r2` | R2 object only, no D1 Event; no bucket delivers nothing |
| Authority `d1` with a bucket present | a D1 Event and no R2 put |
| Unprovable marker | `authority_unavailable`, no write and no attempt on either route |
| Switch lands during a legacy pass | the next R2 put is refused by the fresh precheck; the row is not charged |
| 40 backed-off older rows and newer due rows | the newer due rows are delivered oldest due first; the old rows keep waiting and become due one hour per attempt |
| Reconcile with the control not active | the owed event is delivered; no Workflow instance is created |
| Schema absent | `schema_missing`, no write |
| Query plan (`tests/migration-0066-tick-pending-due.mjs`, real chain, real query text) | before migration 0066: `SCAN catalog_enrichment_tick` plus `TEMP B-TREE FOR ORDER BY`; after it: `SEARCH ... USING INDEX catalog_enrichment_tick_pending_due`, no scan, no sort; the same rows in the same order with and without the index |

Mutation check (executor, local): removing the SQL due ordering, the legacy precheck, the reconcile reordering or the durable marker readback each fails the test.

Not claimed: a production delivery, the C2 switch, an owed tick that already has an R2 object under the same id at the switch (the quiescence and settle proof of AIR-720 owns it), a production apply of migration 0066 or a production query plan, and an atomic fence on the legacy route (the precheck is one fresh read before each legacy delivery attempt; the C2 quiescence owns the boundary).
