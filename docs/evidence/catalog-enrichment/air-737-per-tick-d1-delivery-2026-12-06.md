# AIR-737 slice (a): Catalog Enrichment per-tick delivery on the D1 route (offline, 6 Dec 2026)

Scope: [AIR-737](https://trello.com/c/mByDjKR4) slice (a), independent of the episode redesign (slice (b), pending an owner direction and an Accepted ADR) and of the held AIR-738. Offline only: no migration was applied, no flag, Task or production write.

Changed: `src/catalog-enrichment-store.js` (`deliverTicks`, `tickEventInput`), `src/catalog-enrichment-workflow.js` (`reconcile`). Proof: `tests/catalog-enrichment-d1-delivery.mjs` (real migrations through 0062 on scratch sqlite, the real publisher `src/event-record-store.js`, the real marker `src/event-authority.js`).

What the test proves:

| Case | Result |
| --- | --- |
| Authority `d1`, no R2 bucket | both terminal ticks become `live` `catalog_enrichment` Events with the stable id and the frozen end time; `delivered_at` and the attempt counter move in the same batch; a `started` row is untouched; a legacy `pub_mode` row publishes without the `pub` marker |
| Lost acknowledgement | exact replay: one row, the same `seq`, the tick marked delivered |
| Same id, different body | identity conflict: the stored Event is untouched, one attempt counted, row not delivered |
| Authority `r2` | R2 object only, no D1 Event; no bucket delivers nothing |
| Authority `d1` with a bucket present | a D1 Event and no R2 put |
| Unprovable marker | `authority_unavailable`, no write and no attempt on either route |
| Switch lands during a legacy pass | the next R2 put is refused by the fresh precheck; the row is not charged |
| 40 backed-off older rows and newer due rows | the newer due rows are delivered oldest due first; the old rows keep waiting and become due one hour per attempt |
| Reconcile with the control not active | the owed event is delivered; no Workflow instance is created |
| Schema absent | `schema_missing`, no write |

Mutation check (executor, local): removing the SQL due ordering, the legacy precheck or the reconcile reordering each fails this test.

Not claimed: a production delivery, the C2 switch, an owed tick that already has an R2 object under the same id at the switch (the quiescence and settle proof of AIR-720 owns it), and a pending index (the read is still one pass over the retained tick history).
