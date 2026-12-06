# AIR-737 slice (b): inert Catalog Enrichment episode writer (offline proof)

Date: 6 Dec 2026 (UTC). Scope: [ADR 0247](../../adr/0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md) (Accepted), slice (b) of AIR-737. Offline only: the real migrations through 0067 plus the staged episode schema on scratch sqlite, the real shared publisher and Events authority marker, the real `acquireLease`, `reportTick`, `sealEpisode`, `deliverEpisodes` and `reconcile`. **No production read or write, no migration apply, no gate row, no flag, no Task.**

## What was proven

`tests/staged-catalog-enrichment-episode.mjs` (staged schema, unnumbered) and `tests/catalog-enrichment-episode-d1.mjs` (behaviour):

- Acquire advances `attempt_gen` in the same statement that takes the lease; a held lease advances nothing; a schema without the column keeps the legacy statement and yields no generation.
- Seal: refused with no open row, before the interval, with a live lease or with an empty interval; otherwise one guarded batch freezes the result from the ticks of the interval, records first positives from stored ticks and inserts the next open row at `closed_through+1`. A sealed row cannot be rewritten (trigger).
- Unknown stays NULL: a missing generation tick or a tick that stopped with `error` leaves every total NULL, and the final Event carries NULL, not zero.
- Stopping admission seals without a successor, or removes a proven-empty open row; restart opens at `attempt_gen+1`; opening admission is refused unless Events authority is `d1`.
- Publication: warning, error and final Events use stable ids, the delivered mark commits with the Event; a lost reply is settled by the marker; a failure backs off per row and is retried when due; a delivered episode leaves the owed set.
- Coverage is materialized once: `reportTick` sets `catalog_enrichment_tick.covered` (1 or NULL) at the tick's terminal write, and the replaced `catalog_enrichment_tick_pending_due` index (same name and due expression, `AND covered IS NULL`) keeps covered history out of the owed read. A tick without a generation or an admitted episode stays owed per tick; `deliverTicks` and the Monitor aggregate use the one predicate. An unknown or partial coverage schema is `invalid`: per-tick delivery is refused and the Monitor reports unknown.
- A proven zero-work interval (`units`, `film_steps`, `errors`, `failed_statements` all 0) owes no final, in the owed query and in the episode owed index.
- Transitions carry all counts null and the real observation (`failedStatements`/`errors`, generation) of the first positive tick, with `occurredAt` equal to that tick's `finished_at`.
- Idle is PROVEN (`idleProof` in the drain): known capability, nothing runnable, nothing deferred to a future retry (`earliestWake`); runnable, held or unknown never seals. The generation is read before the recheck and bound to the seal CAS (`observedGen`), so a successor that took and released a lease in between is not folded in. A paused or inactive control closes as `stopped` with the successor kept (the published final says `stopped`); `openAdmission` computes `lower_gen = attempt_gen+1` in one statement.
- A failed future-retry read (a persisted backed-off signal whose read fails, then recovers) is unknown and never seals: the capability is read once and shared, and `earliestWake` is strict only for the seal verdict.
- Gate-off compatibility: `acquireLease` picks the statement by a read-only column probe, so a normal legacy acquire through the real drain adds no failed statement to the legacy tick (asserted through `W.run`).
- One capability contract: the report, delivery, Monitor and episode functions use the same four-object probe (pinned equal by a test); `reportTick` refuses the terminal write on an invalid capability (a probe failing during the report, then recovering, never leaves a covered-generation tick published per tick).

## Limits

Nothing here proves behaviour on production D1: the migration is not applied, the first open row does not exist, and activation (AIR-739) needs Events authority `d1` and the pre-gate invocation drain proof under a separate owner GO. The frozen result's provenance stays NULL (`provenance_json` NULL, Event `provenance: null`): a receipt count is not measured provenance, and the one measured freeze belongs to AIR-769. The held `migrations/on-hold/0061` and AIR-738 are untouched.
