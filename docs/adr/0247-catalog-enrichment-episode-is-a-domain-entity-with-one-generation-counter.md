# ADR 0247: A Catalog Enrichment episode is a small domain entity, sealed once, reported through the shared D1 publisher

**Status:** Proposed  
**Original decision date:** unknown (concept direction M2 chosen by the Product Owner on 2026-12-06; this record is not yet accepted)  
**Recorded at:** 2026-12-06, design pinned to `main` `36783d9`  
**Approval source:** not documented (the concept direction is [the owner's M2 decision on AIR-737](https://trello.com/c/mByDjKR4#comment-6b151f7f00ecbfd48bbd5154); acceptance of this text is a separate decision)  
**Related work:** [AIR-737](https://trello.com/c/mByDjKR4); [ADR 0233](0233-catalog-enrichment-episode-report.md); [ADR 0240](0240-events-are-d1-owned-relational-facts.md) decisions 2, 5, 11; [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) decision 20 (AIR-769 stream); [AIR-796](https://trello.com/c/VsNN5CNN) authority; [AIR-738](https://trello.com/c/Dcbdlf40) (held); [AIR-739](https://trello.com/c/xx13311j); superseded candidate [PR #1228](https://github.com/vladimino/iptv-watchlist/pull/1228)  
**Supersedes:** None. It amends the *physical shape* and the *publication path* of ADR 0233 (the generation interval carriers, the immutable report rows, the stored cutoff and `emission`). The product semantics of ADR 0233 are unchanged. On acceptance the registry marks the amended clauses.  
**Superseded by:** None

## Context

ADR 0233 (Accepted) fixes what the owner sees: one final report per busy episode, one warning and one error at their first observation, unknown totals never shown as zero, no idle or hold flood, the Monitor independent, and reporting never part of the effect batch. Its physical shape (five columns on the shared `projection_run` lease, a note table, an immutable report table, a stored confirmed cutoff and a frozen `emission` on the tick) was delivered inert in PR #1228 and migration `0061` (on hold). Three independent reviews of PR #1228 found the same structural problem: an immutable report row has no indexed owed state, so reaching an old undelivered report needed a scan or a `LIMIT` that could starve it. [ADR 0240](0240-events-are-d1-owned-relational-facts.md) decision 2(c) now requires a durable admission row in the domain's own table with an indexed pending marker, and decision 11 hands the episode design to this record. The Events publisher (`event_record`, `src/event-record-store.js`) and the authority marker (`src/event-authority.js`) are delivered.

Facts read in `main` `36783d9` (not assumed):
- `acquireLease` is one conditional upsert on `projection_run`; `leaseId` is `lease-<runId>`, so a retried step after expiry takes the lease again with the same id.
- The drain writes one `catalog_enrichment_tick` row per run, best effort (insert at start, a terminal update in `finally`), with the counters of the run and a `stop` reason; `stop = error` after a throw can carry partial counters.
- The run record (`readRunRecord`/`casRunRecord`) is a JSON text replaced as a whole by every transition; nothing durable may live in it.
- ADR 0244 decision 20 attributes receipts with `measure_gen = projection_run.attempt_gen` and freezes C1 provenance as a disjoint sum over the closed interval; `src/canonical-receipt-measure.js` binds it only when the schema has `attempt_gen` (`attemptGenCapability`). The column does not exist in the active chain.

## Decision

**An episode is a small domain entity. Its row holds its boundaries, its frozen result and the minimum pending state. It is the one freeze of the interval (ADR 0244 decision 20 does not get a second one). Reporting never joins the effect batch.** This record authorizes no migration, apply, flag, activation, switch or production write.

1. **One operational counter.** `projection_run.attempt_gen` (nullable integer, one column) advances by one in the same statement that takes a free `catalog_enrichment` lease, and that statement returns the value (`RETURNING`). It is the generation of ADR 0233 and the `measure_gen` of ADR 0244: one numbering, one column, one definition. A reply that is lost leaves the invocation without a generation: effects continue under the existing lease proof, the run writes no generation, and that generation is a missing observation (unknown), never a guess.
2. **The observation is the existing tick row.** `catalog_enrichment_tick` gains a nullable `attempt_gen` with a unique partial index. A run that holds a generation writes its tick under the id `<runId>-g<gen>`, so a re-acquisition with the same lease id is its own row. The tick is already best effort and already carries the counters; no note table exists. A tick is *complete* when it is terminal and its `stop` is not `error`; otherwise the generation is partial. A generation with no tick is missing.
3. **The episode row** `catalog_enrichment_episode` (one per episode): `lower_gen` (key), `closed_through` and `closed_at` and `close_reason` (`quiescence` or `stopped`), the frozen result at close (`units`, `film_steps`, `errors`, `failed_statements`, `by_source`, `provenance`; NULL is unknown and never read as zero), `first_warning_gen` and `first_error_gen` (the first tick with a positive count, set once), the delivered marks of the warning, the error and the final, and `attempts` with `next_attempt_at` for the retry. At most one row is open. A partial index over the rows that still owe an Event is the only reachability of owed reports; there is no scan of the Events or of the tick history and no stored copy of an Event body.
4. **Normal path.** A run ends: it writes its tick, then, if the tick carries a first positive `failedStatements` or `errors` and the episode has none yet, it records that tick on the open episode and publishes the warning or error Event (`ceep-<lower>-sql_warning-1`, `ceep-<lower>-enrichment_error-1`) at once. When the workflow has confirmed quiescence by its existing recheck of runnable work, it **seals** the episode in one D1 batch: the statement carries the generation the last run observed and refuses unless `attempt_gen` still equals it and no lease is live, writes `closed_through`, computes the frozen result from the ticks of `[lower_gen, closed_through]` (the unique index range) and, for `provenance`, from the receipts of `measure_gen` in the same interval (the ADR 0244 sum, no second freeze), and inserts the next open row at `closed_through + 1`. The final Event (`ceep-<lower>-final`) is then built from that row and published. A control stop seals the same way with `close_reason = stopped`, asserting the control is actually paused or inactive and no lease is live; queued work belongs to the next episode. Yield, hold, backoff, `lease_held`, `handover_failed` and `lease_lost` seal nothing.
5. **Publication is atomic and is not rebuilt.** Each Event goes through `publishEvent` of the shared publisher with a witness: the Event insert and the update of the delivered mark are one D1 batch. After a first successful write the `event_record` row is the historical Event and is never rebuilt. If the batch did not commit, nothing was published, and the Event is built again from the episode row in the current format (no old generator versions, no stored serialization). On a lost reply the delivered mark and the readback by id are read before building. The exact-replay and conflict contract of the publisher is unchanged: a different body under the same id is `event_identity_conflict`, never a success.
6. **Pending and retry.** Owed Events are delivered by the drain at run end and by the existing reconcile (which already delivers while the control is paused or not active), oldest due first, bounded by the pending set, one row backs off with `attempts` and `next_attempt_at`; a row that keeps failing cannot hide another.
7. **Gate and sink.** The first episode row is the gate: it is inserted with `lower_gen = attempt_gen + 1` computed in its own statement. A tick whose generation is below that row is a legacy tick and keeps the per-tick Event (the per-tick D1 route is delivered independently). The gate is never opened before the Events authority is `d1`; before that every tick keeps its own Event. The activation is [AIR-739](https://trello.com/c/xx13311j) and a separate owner GO.
8. **Honest totals.** Final totals are known only when every generation of the interval has a complete tick; otherwise they are unknown, not zero. A positive observation on a partial tick still owes its warning or error. An interval that is proven empty (all ticks complete, all sums zero, no transition owed) publishes nothing; a seal with a missing generation is not empty. A tick or a receipt that arrives for a closed generation changes neither the frozen result nor an Event already visible; late receipts stay in the residual of ADR 0244.

**Removed from ADR 0233's physical shape:** `reporting_baseline_gen`, `last_closed_gen`, `boundary_through`, `boundary_revision` on the lease, the stored cutoff in the run record, the note table, the immutable report table, `emission` on the tick, and every trigger that guarded them. **Not decided:** the migration number (the next free one at delivery), who lands the `attempt_gen` column first (the first delivery carries it, the other consumes it through `attemptGenCapability`), the gate's activation, the C2 switch, or the fate of the held `0061`.

## Alternatives considered

- **Immutable report row as an outbox (A2).** Not chosen by the owner: a second carrier, five lease columns and a stored body for a need the episode row already covers.
- **Generation allocated inside the tick insert.** Rejected: it makes reporting part of the start of a run.
- **A stored cutoff before the seal.** Rejected: the run record is replaced whole, and a stored but uncommitted cutoff creates the split-attribution window; the seal is the witness.
- **Versioned renderers and a frozen serialized body.** Rejected by the owner: the atomic publish makes a historical renderer unnecessary.

## Consequences

Fewer tables and triggers than `0061`; one generation shared with the receipt accounting; owed work reached by an index. Cost: a new table, two columns, an amendment of ADR 0233's carriers, and the seal batch must be proven on real D1 limits (the interval is bounded by the ticks and receipts of one episode). An episode that runs very long has a seal statement that sums more rows; the evidence of the delivery card measures it before activation.

## Recovery and migration boundary

Additive schema only, next free number at delivery, inert until the gate row exists. Code rollback to a binary without episode support after the first episode row is unsupported (the same rule as ADR 0233). No operation is authorized here.

## Evidence

- **Original decision:** [AIR-737 concept direction M2](https://trello.com/c/mByDjKR4#comment-6b151f7f00ecbfd48bbd5154).
- **Implementation:** none. The independent per-tick D1 adapter is a separate slice.
- **Dated verification:** not recorded; the delivery card proves the seal, lost reply, late tick and receipt, owed recovery with more than one batch of pending rows, partial and missing generations, and the query plans on the real SQLite stand-in.
- **Uncertainty:** the seal's cost for a long episode on D1; the exact home of the `attempt_gen` column.

## Follow-ups

Delivery slice (inert schema, seal, episode writer, offline proof); AIR-769 consumes the shared generation; [AIR-739](https://trello.com/c/xx13311j) activation after the Events authority is `d1`.
