# ADR 0229: The per-field provenance measurement of an EPG Producer unit is durable in the same fenced batch as the effect it measures; totals are an idempotent aggregate keyed by stable effect identity, shown beside (never merged with) the C1 totals

**Status:** Proposed
**Original decision date:** Concept direction 2026-11-29 (owner direction recorded on the card, see Approval source); this ADR text is not yet decided
**Recorded at:** 2026-11-29
**Approval source:** Concept direction only: [owner direction for concept A, "not measured" legacy and separate EPG totals](https://trello.com/c/zMCtYD8t#comment-6b0c2055fb9ce039f275dd8a). It is **not** a final disposition of this ADR. A final `Accepted`/`Rejected` needs the Controller-recorded, ADR-specific owner decision (see the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate)); until then this ADR stays `Proposed` and its PR must not merge.
**Related work:** [AIR-706](https://trello.com/c/zMCtYD8t) (this decision); [AIR-701](https://trello.com/c/0BGqFZaW) (validation-only compatibility of `counts.provenance`, delivered); [AIR-633](https://trello.com/c/z6MFlDvW) (per-field provenance, [PR #1048](https://github.com/vladimino/iptv-watchlist/pull/1048)); [AIR-636](https://trello.com/c/0jJADYxg) (natural acceptance, a separate card that consumes these counts); [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) with AIR-708 to AIR-711 (per-unit obligations and background repair).
**Supersedes:** None
**Superseded by:** None (completes the durable half of [ADR 0214](0214-film-metadata-per-field-provenance.md) decision 13; does not rewrite it)

## Context

Confirmed on `main` (2026-11-29):

- ADR 0214 decision 13 requires the EPG producer outcome to count fills, adoptions, replacements, the refusal reasons, `source_absent`, `superseded_kept`, `same_rank_conflict`, `agreement_stale`, `provenance_mismatch` and the history rows written, and `GET /api/admin/settings` to show them. These counts are the evidence of the natural acceptance.
- The writer reports them as `counts.provenance` (vocabulary of `emptyCounts` in `src/film-metadata-provenance.js`). They are counts of per-field decisions; the writer has **no** breakdown by field name.
- `applyEpgUnits` (`src/canonical-epg-producer.js`) sums them in memory per call. A one-unit sub-plan is used by the driver (`applyOne`), and `interpretApply` validates and then **discards** the object (AIR-701). Nothing is durable.
- Three paths of `applyFilmFacts` (`src/canonical-producer-adapters.js`) produce a unit outcome:
  1. `prePlanFilmFacts(...).noop` returns **before** `receiptedWrite`: no receipt, no batch. This covers a refusal-only plan **and** a replay of content that is already stored, so an earlier applied effect can be seen again as `noop` without any receipt being read.
  2. `receiptedWrite` in atomic mode: the canonical mutation and the `applied` receipt are one fenced batch; its measurement exists only in memory.
  3. `already:true` (same `request_id` applied before): the earlier measurement is not returned.
- Writer commit and the driver's cursor commit (`commitSlice`, flushed also by `SLICE_STATEMENT_CAP`) are different D1 batches. A crash, deadline, yield, retry, same-generation successor or handoff between them re-visits the unit; the replay is path 1 or 3 and the measurement is lost. A counter increased with the cursor loses this window by construction, and cannot tell "measured zero" from "not measured".
- `canonical_producer_run` holds only `n_applied/n_noop/n_kept/n_failed`; `canonical_producer_unit_result` is the failure/retry contract and feeds `liveMembershipCount` and freshness. `GET /api/admin/settings` (`src/admin/settings.js`) sums provenance only over the retained C1 `catalog_enrichment_tick.counts_json`.
- The `request_id` of a film-facts write is derived from the input digest and target and is stable across passes and generations (it is the receipt's primary key).

## Decision

Direction approved by the owner for the concept (record above): exact durable measurements, atomic with the operation that produced them, idempotent aggregation; legacy shown as not measured, no backfill; separate EPG and C1 totals. The rest of this section is the proposed detailed contract.

1. **One measurement per effect identity, written with the effect.**
   - *Applied effect.* The writer's atomic batch also inserts one row of a new sidecar `canonical_provenance_measure`, keyed `measure_key = request_id` (the receipt's identity), in the **same fenced batch** as the mutation and the receipt. Either all three exist or none. The sidecar is not a column of `canonical_write_receipt`: that table is generic across Film/Person and operations and is not changed.
   - *Refusal-only or already-stored no-op (path 1).* There is no receipt and nothing to be atomic with, so the observation is written by its own idempotent statement. `measure_key = 'obs:' + digest(unit id, stored Film revision, the standing/pin digest the plan read, input digest)`. The same observation repeated (a replay, a successor pass, a repair pass) is the same key and adds nothing; a changed revision, pins or input is a new observation and is counted once. No receipt is invented and no revision is bumped.
   - *Replay of an applied effect (path 3).* The measurement is **read** from the sidecar by `request_id`. A receipt older than the sidecar has no row; the replay then records one `unmeasured` row under that `request_id` (idempotent), so each effect ends with exactly one row: `measured` or `unmeasured`.
2. **Totals are an idempotent aggregate, not a scan and not a sum of snapshots.** Each insert is followed in the same batch by an update of a single aggregate row per provenance mode (`hold`, `enforce`), applied only when the insert took effect (`changes() = 1` guard). Replays, retries and cap-flush therefore cannot double count, and a crash cannot lose a counted effect. Chain outcomes, Events Log reports and immutable run snapshots are **never** summed to produce totals, so a stop/retry/pass chain cannot repeat them. Measurements taken while provenance mode is `off` carry no metrics and are not rows.
3. **The driver does not aggregate.** It continues to validate `counts.provenance` strictly (AIR-701) and to treat it as non-outcome. Its outcome semantics, strike machine, cursor, freshness, receipts, authority fences, recovery classes and `canonical_producer_unit_result` contract are unchanged; no success-measurement queue is added to that table. The writer-side rows are the durable truth; the in-memory object only returns to the caller for coverage.
4. **Coverage is explicit.** The aggregate row carries `measured_effects`, `unmeasured_effects`, the first measured mode revision (`since_revision`) and the last revision seen. Legacy and pre-`enforce` effects (for example those of generation 522, applied before enforce) are shown as **not measured**, never as zero, and are **not backfilled**. A pass that is partial, stopped or superseded contributes exactly the effects it committed; a unit not visited contributes nothing and is not reported as zero. "Zero measured" (a row with all counts zero) and "not measured" (no row, or an `unmeasured` row) stay distinguishable.
5. **History is not doubled.** The `history` count in the aggregate is the writer's own `history rows written` for the measured effects. The actual `film_metadata_history` total that `GET /api/admin/settings` already shows is a separate, independent reading; the two are never added, and neither is merged with C1.
6. **Admin read.** `GET /api/admin/settings` gains an EPG Producer block next to the C1 `outcomes` block: the two aggregate rows (one read, bounded), the mode, the revision, coverage and the actual history count. EPG and C1 totals are separate; C1 totals are untouched and not doubled. A missing table or unreadable row is reported as unavailable, not zero. No new Monitor alert. Read-only; the route stays within [read side effects](../reference/api/read-side-effects.md).
7. **Retention.** Measure rows are not pruned by this ADR: a row is the dedup identity for as long as its `request_id` can be replayed. Any later pruning needs its own decision proving that the identity can no longer be replayed. The aggregate row is the bounded read; its size does not grow.
8. **Background repair and per-unit obligations (ADR 0228, AIR-708 to AIR-711).** Repair runs apply units through the same `applyFilmFacts`, so they use the same identities: no loss, no duplicate, no change of responsibility or freshness. `film_identity` obligations carry no provenance metrics.
9. **Granularity.** Counts are of per-field decisions as the writer produces them. A breakdown by field name does not exist in the writer and is **not** decided here; it would be a new product requirement.
10. **Strict vocabulary.** The measurement vocabulary is exactly the writer's (`PROVENANCE_METRICS` and `PROVENANCE_REFUSALS` in the driver, `emptyCounts` in the writer), and an unknown key is refused as today. The semantic outcome counters and the fail-closed rules of `interpretApply` (malformed, contradictory, unknown) do not change.

## Alternatives considered

- **B. Derive from history rows and receipts.** `history` and part of fills/replacements only; refusals, `source_absent`, `agreed`, `same_rank_conflict` and `agreement_stale` are durable nowhere. Cannot meet D13. Rejected at concept level by the owner direction.
- **C. Columns on `canonical_producer_run`, incremented with the cursor, with a coverage lower bound.** Smallest diff, but loses the writer-to-cursor window and every `already`/noop replay. It weakens the approved exact D13 and was rejected by the owner direction.
- **Receipt column instead of the sidecar.** Rejected here: it changes a generic table that other operations share and cannot hold a receipt-less observation.
- **A separate queue of success measurements in `canonical_producer_unit_result`.** Rejected: that table is the failure/retry/freshness contract and `liveMembershipCount` reads it.

## Consequences

- Exact totals independent of crash, cap-flush, yield, retry, replay, successor and handoff, using the existing request identity.
- One additive migration (two tables: sidecar and aggregate), and a change inside the writer's atomic batch (shared with the driver and the canonical writers). Statement count and batch limits of that batch must be verified in the slice.
- A new observation row per distinct refusal-only observation: bounded by distinct (revision, pins, input) per unit, not by passes.
- A real zero is never confused with unmeasured; legacy stays visibly unmeasured.
- Complexity: two identities (effect and observation), which is the minimum that separates cumulative effects from pass coverage.

## Recovery and migration boundary

- **Staged, reader-first, each stage its own gate:** (S1) an inert additive migration (empty tables) and its schema contract, applied only by a separate owner GO; (S2) the admin reader, tolerant of missing tables, no writer; (S3) the writer and `already`/noop paths, active only when the tables are present and provenance mode is `hold` or `enforce`, so the activation is the deploy after the migration, with no new feature flag; (S4) a dated natural readback. Each of S1 and S3 needs its own owner GO; this ADR authorizes none.
- **Rollback.** Code rollback returns to the validation-only driver (current `main`); committed measure rows, the aggregate and receipts stay and are not reverted by code. Tables are additive and inert when unread. No lease, counter or flag is reset; no recovery class is added.
- Nothing here runs the Producer, EPG, Discovery, Sync or TMDB, or changes flags, Tasks, Access, R2 or D1.

## Evidence

- **Original decision:** owner concept direction (link above); independent Concept Review: [comment](https://trello.com/c/zMCtYD8t#comment-6b0c12dc0d96b016c1202e53) thread on the card.
- **Implementation:** none; [AIR-701](https://trello.com/c/0BGqFZaW) delivered validation only.
- **Dated verification:** not recorded; offline code reading of `main` at the time of writing.
- **Uncertainty:** the exact batch statement budget when the sidecar and aggregate statements join the atomic batch; whether a zero-count no-op observation needs a row or only a coverage count (a slice detail that must keep "zero measured" distinguishable from "not measured").

## Follow-ups

Proposed independent slices after Accepted and owner GOs: migration plus schema contract; admin reader; writer sidecar with the three paths and the real applier-to-driver-to-durable-to-admin regression; natural readback handed to [AIR-636](https://trello.com/c/0jJADYxg) without closing it. Reference updates then: `docs/reference/data/producer-driver.md`, `docs/reference/data/d1-schema.md`, `migrations/README.md`, `docs/reference/domain/events.md` if an outcome changes, the admin settings contract, observability architecture and dated evidence.
