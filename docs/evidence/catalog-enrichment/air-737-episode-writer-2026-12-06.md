# AIR-737 slice (b): inert Catalog Enrichment episode writer (offline proof)

Date: 6 Dec 2026 (UTC). Scope: [ADR 0247](../../adr/0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md) (Accepted), slice (b) of AIR-737. Offline only: the real migrations through 0067 on scratch sqlite, the real shared publisher and Events authority marker, the real `acquireLease`, `reportTick`, `sealEpisode`, `deliverEpisodes` and `reconcile`. **No production read or write, no migration apply, no gate row, no flag, no Task.**

## What was proven

`tests/migration-0067-catalog-enrichment-episode.mjs` (schema) and `tests/catalog-enrichment-episode-d1.mjs` (behaviour):

- Acquire advances `attempt_gen` in the same statement that takes the lease; a held lease advances nothing; a schema without the column keeps the legacy statement and yields no generation.
- Seal: refused with no open row, before the interval, with a live lease or with an empty interval; otherwise one guarded batch freezes the result from the ticks of the interval, records first positives from stored ticks and inserts the next open row at `closed_through+1`. A sealed row cannot be rewritten (trigger).
- Unknown stays NULL: a missing generation tick or a tick that stopped with `error` leaves every total NULL, and the final Event carries NULL, not zero.
- Stopping admission seals without a successor, or removes a proven-empty open row; restart opens at `attempt_gen+1`; opening admission is refused unless Events authority is `d1`.
- Publication: warning, error and final Events use stable ids, the delivered mark commits with the Event; a lost reply is settled by the marker; a failure backs off per row and is retried when due; a delivered episode leaves the owed set.
- One owed predicate: a tick covered by an episode is not owed per tick, a tick without a generation always is; `deliverTicks` and the Monitor aggregate use it.
- `reconcile` seals at a confirmed paused control before the not-active return and delivers what is owed; a live lease blocks the seal.

## Limits

Nothing here proves behaviour on production D1: the migration is not applied, the first open row does not exist, and activation (AIR-739) needs Events authority `d1` and the pre-gate invocation drain proof under a separate owner GO. Provenance of the frozen result is a minimal count of receipts attributed by `measure_gen`; its richer semantics belong to AIR-769. The held `migrations/on-hold/0061` and AIR-738 are untouched.
