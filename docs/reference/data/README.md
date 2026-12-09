# Data and storage contracts

- [D1 schema v1 and R2 mapping](d1-schema.md) — the D1 contract for the production database `iptv`; authority is per domain ([authority per domain](../../architecture/persistence-and-migration.md#authority-per-domain)) and the Worker reads D1 through the [D1 catalog views](../api/d1-catalog.md) and the domain adapters.
- [Producer run store](producer-run-store.md) — the dormant store layer of the durable EPG canonical producer pass (S4-3, [ADR 0128](../../adr/0128-epg-canonical-producer-durable-execution.md)); not wired.
- [Producer driver](producer-driver.md) — the dormant durable driver of the EPG canonical producer pass (S4-4, [ADR 0128](../../adr/0128-epg-canonical-producer-durable-execution.md)); not wired.
- [Predictions change capture and old-writer closure](prediction-change-capture.md) — historical and superseded first iteration of ADR 0245 node P18 (snapshot token, enumeration, fence guard); NOT the live P18 contract, which is the migration-control contract below. Not wired.
- [Predictions migration-control contract](prediction-migration-control-contract.md) — the explicit change-journal and reversible legacy-closure contract of ADR 0245 decision 16 (P18 rework), the dormant consumer and fence proven against it, and the exact task split (S1, S1_APPLY, S2, P18, ENABLE, P11, RETIRE). Contract only: nothing is applied or enabled.
- [Predictions shadow backfill and incremental reconciliation](prediction-shadow-backfill.md) — ADR 0245 node P8, offline preparation: pinned snapshot token, the ENABLE (L2) and shadow-write (L3) envelopes as data, the journal consumption protocol with a persisted acknowledgement, and the three findings that block the L3 request. Dormant: nothing is enabled, snapshotted or written.
- [Relational Predictions repository](film-prediction-repository.md) — the dormant read and guarded-write contract over the 0064 tables keyed by `film.id` (ADR 0245 node P2, AIR-882): typed outcomes, owner and pointer guards, immutability and replay semantics, bounds. No live caller.
- [Prediction comparator and dry-run reconciler](film-prediction-reconciler.md) — the offline N-candidate comparator (C3/C3a), holder attribution, version-and-generation parity and control-state mapping of ADR 0245 section 9 (node P4, AIR-884). Pure, no caller, no write.
- [ADR-0001](../../adr/0001-d1-schema-v1.md): why this schema is versioned and frozen.
- [Staged generation import](d1-schema.md#staged-generation-import-schema-v2) — schema v2 (`migrations/0002_generation_stage.sql`) and the executor's staged path for [ADR-0021](../../adr/0021-staged-atomic-generation-import.md); not applied to any database.

No migration, binding or production access is authorized by this reference.
