# ADR 0229: The per-field provenance measurement of an EPG Producer unit is durable in the same fenced batch as the effect it measures; coverage and outcome evidence are exact per run and pass, and global totals stay separate from C1

**Status:** Proposed
**Original decision date:** Concept direction 2026-11-29 (owner direction recorded on the card); this ADR text is not yet decided
**Recorded at:** 2026-11-29
**Approval source:** Concept direction only: [owner approval of concept A, "not measured" legacy and separate EPG totals](https://trello.com/c/zMCtYD8t#comment-6b0c21182fb04fff22de1f5f). It is **not** a final disposition of this ADR. A final `Accepted`/`Rejected` needs the Controller-recorded, ADR-specific owner decision (see the [ADR merge gate](../process/agent-workflow.md#adr-merge-gate)); until then this ADR stays `Proposed` and its PR must not merge.
**Related work:** [AIR-706](https://trello.com/c/zMCtYD8t) (this decision); [AIR-701](https://trello.com/c/0BGqFZaW) (validation-only compatibility of `counts.provenance`, delivered); [AIR-633](https://trello.com/c/z6MFlDvW) (per-field provenance, [PR #1048](https://github.com/vladimino/iptv-watchlist/pull/1048)); [AIR-636](https://trello.com/c/0jJADYxg) (natural acceptance, a separate card that consumes these counts); [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) with AIR-708 to AIR-711 (per-unit obligations and background repair); [ADR 0208](0208-canonical-producer-outcome-events.md) (outcome events).
**Supersedes:** None
**Superseded by:** None (completes the durable half of [ADR 0214](0214-film-metadata-per-field-provenance.md) decision 13; does not rewrite it)

## Context

Confirmed on `main` (2026-11-29):

- ADR 0214 decision 13 requires the **EPG producer outcome** to count fills, adoptions, replacements, the refusal reasons, `source_absent`, `superseded_kept`, `same_rank_conflict`, `agreement_stale`, `provenance_mismatch` and the history rows written, and `GET /api/admin/settings` to show totals, mode, revision and history count. They are the evidence of the natural acceptance.
- The writer reports them as `counts.provenance` (vocabulary of `emptyCounts` in `src/film-metadata-provenance.js`): counts of per-field decisions, with no breakdown by field name.
- `applyEpgUnits` sums them in memory per call. The driver applies a one-unit sub-plan (`applyOne`); `interpretApply` validates and then **discards** the object (AIR-701). Nothing is durable.
- `producerRequestId` (`src/canonical-producer-adapters.js`) derives the request id from origin, operation, **source event**, target and content digest. The EPG source event is per run (`epgEvent(runId)`, one per published generation `P:g`). So the same event and content give the same id across passes, handoffs and retries of that run; a **new** event gives a different id even for the same content. ADR 0228 repair runs under the original exact `P:g` event.
- Three paths of `applyFilmFacts` produce a unit outcome: (1) `prePlanFilmFacts(...).noop` returns **before** `receiptedWrite`: no receipt, no batch; it covers a refusal-only plan **and** a replay of content already stored (so an earlier applied effect can reappear as `noop` without any receipt being read); (2) `receiptedWrite` in atomic mode: mutation and `applied` receipt are one fenced batch; (3) `already:true`: the same request id was applied before, and the earlier measurement is not returned. A receipt `unknown` left by the residual race (`atomic_mark_missing`) is settled by readback and `reconcileReceipts`.
- Writer commit and the driver's cursor commit (`commitSlice`, flushed also by `SLICE_STATEMENT_CAP`) are different D1 batches. A crash, deadline, yield, retry, successor or handoff between them re-visits the unit through path 1 or 3 and the in-memory measurement is lost. A counter increased with the cursor loses this window and cannot tell "measured zero" from "not measured".
- `canonical_producer_run` holds `n_applied/n_noop/n_kept/n_failed` and `unit_count`, committed atomically with the cursor per `(run_key, pass_no)`. `canonical_producer_unit_result` is the failure/retry/freshness contract and feeds `liveMembershipCount`. `passedOutcomeStatements` freezes one `passed` outcome per `(P, g)`; ADR 0228 repair has its own reporting boundary and commits no second passed outcome.
- `GET /api/admin/settings` sums provenance only over the retained C1 `catalog_enrichment_tick.counts_json`.

## Decision

Approved at concept level by the owner: exact durable measurements, atomic with the operation that produced them, idempotent aggregation; legacy shown as not measured, no backfill; separate EPG and C1 totals. The rest is the proposed detailed contract.

**Scope.** Accounting applies to the EPG origin only (`origin = epg`, operation `film_facts`), including the EPG pass, retry, ADR 0228 repair and receipt reconciliation of those receipts. C1 and every other caller of the shared writer write nothing here and their counts are untouched. The measurement is validated with the strict vocabulary and integer rules of `checkProvenance` **before** any statement is built; an invalid object is refused, nothing is persisted, and the semantic outcome counts and fail-closed rules of `interpretApply` do not change.

### Identities

1. **Applied effect.** `effect_key = request_id`. One sidecar row `canonical_provenance_effect(effect_key PK, run_key (= the request's source event), first_pass_no, mode, mode_revision, state measured|unmeasured, counts_json, created_at)`.
2. **Observation (no receipt).** `obs_key = digest(exact source event, target, input digest, read Film revision, standing/pin digest read, provenance mode, mode revision)`. A genuinely new observation (any of these differs) is a distinct key and is counted once; the same visit repeated is the same key.

### Precedence on every path (both no-op and already)

3. A visit resolves the **authoritative applied receipt for the unit's `request_id` first**, then everything else:
   - an `applied` receipt with a sidecar row: use that original measurement, mode and revision; add nothing;
   - an `applied` receipt **without** a sidecar row (legacy, pre-ledger, rollback gap, or settled from `unknown` by readback): record one `unmeasured` effect row under that `request_id` (idempotent). It is never turned into a new measured no-op, even when the pre-plan says `noop` because the content is stored;
   - no applied receipt for this request and `prePlan.noop`: an observation as in 2. A repeated crash/replay of the same visit gives the same `obs_key`.

### Atomic commits

4. **Applied effect.** The effect row and the aggregate updates (5 to 7) are statements of the **same fenced batch** as the mutation and the receipt; all or none. `canonical_write_receipt` and `canonical_producer_unit_result` are not changed.
5. **No-op observation.** One fenced atomic batch: the observation insert and the aggregate updates, guarded by a revalidation in SQL of the facts the plan used: Film revision equals the read revision (the writer must bump the revision on any change of a provenance row or standing: an implementation precondition to be proven), authority marker open, the producer owner, the provenance mode and revision unchanged. A lost fence creates **no** evidence and does **not** advance coverage; the unit is revisited. It is never a standalone unguarded statement.

### Exact run and pass aggregate

6. **`canonical_provenance_pass(run_key, pass_no)`**, one row per EPG run pass (bounded by the number of passes, not by units), mirroring the run row's key. It holds the metric totals of the effects and nonzero observations **first attributed to that pass**, the mode and mode revision range, `measured_visits` and `unmeasured_effects`. Effect dedup is independent of the pass (the effect key has no pass), so a later pass or a repair replay reads the effect and adds nothing to metrics. The run's total is the sum of its pass rows: no effect appears twice.
7. **Global totals** remain one row per mode (`hold`, `enforce`), lifetime, updated in the same batch under the same insert-took-effect guard (`changes() = 1`). They are never derived from outcomes, Events Log reports or snapshots, and are separate from C1.
8. **Coverage is computed, not asserted.** For `(run_key, pass_no)`: `eligible = unit_count`; `visited = n_applied + n_noop + n_kept + n_failed` (exact, atomic with the cursor); `measured_visits` is incremented **by the new driver in the same `commitSlice` batch as the cursor**, only for a unit whose applier answered with the marker `measured:true` (the writer persisted or verified the measurement); `unmeasured = visited - measured_visits`; `not visited = eligible - visited`. A stopped, partial, superseded or off/legacy pass is therefore exact: a unit not visited is not zero, a unit visited by an old driver or writer is **not measured**, and a run with no pass row is "not measured". This detects any mixed-version in-flight work without a fence and without a flag.
9. **Zero-count visits write no row.** A no-op or applied unit whose measurement has all counts zero under an active, marked visit is a measured zero, counted only by `measured_visits`, so an ordinary all-noop pass of several thousand Films writes **zero** observation rows and one pass-row update per slice batch (statements already inside the slice batch). Only nonzero observations (refusal-only noops) write a row, once per distinct observation.

### Outcome evidence and repair

10. **Frozen outcome.** At `commitPassComplete`, the passed outcome freezes a copy of the run's pass aggregate (metrics plus the coverage of 8) into its counts. It is immutable (ADR 0208); later rows never rewrite it. **Repair** (ADR 0228) is read as a separate boundary: its effects and observations attribute to the repair pass and are reported as a **delta** in the repair aggregate report; the cumulative view of `(P, g)` is the frozen outcome plus the repair deltas read live from the pass rows. Snapshots are never summed through a stop/retry/pass chain.
11. **History.** `history` is the writer's own rows written for the measured effects; the actual `film_metadata_history` count shown by the admin settings is an independent reading and is never added to it nor merged with C1.

### Admin read

12. `GET /api/admin/settings` gains an EPG Producer block beside the C1 `outcomes` block: the two global rows (one bounded read), mode, revision, the latest run's frozen outcome and coverage, and the actual history count. Missing tables, a malformed row or an unreadable read is **unavailable/unknown**, never zero. No new Monitor alert; read-only under [read side effects](../reference/api/read-side-effects.md).

### Retention and bounded cost

13. Dedup horizon: an effect or observation key is replayable only while its source event can run again, that is until the run is `passed` and a newer generation is published and no ADR 0228 repair is possible for it. Rows older than that horizon (the run and its frozen outcome exist) are prunable; the per-run, per-pass rows and the global totals are kept. Pruning is a separate slice. Growth is bounded by: one pass row per pass; one effect row per applied unit per event; one observation row per **distinct nonzero** observation, at most `unit_count` per generation (typically the refused fraction, not the several thousand units of a normal pass; g523 is an example of the all-noop case: zero rows). Per slice the extra work is the aggregate update statements inside the existing slice batch; admin read cost is constant.

### Compatibility, rollout and rollback

14. **Schema and versions.** The writer writes a sidecar only when the schema contract shows the tables and the provenance mode is `hold` or `enforce`; otherwise it answers without the `measured` marker, so the visit counts as not measured. A malformed schema fails closed for the measurement path only and never changes the semantic outcome.
15. **Old and in-flight work.** After the writer/driver change is deployed, an old Workflow invocation, an old receipt version or in-flight work can still commit without a sidecar. It is not prevented (no new fence, no flag) but **detected** by 8 as `unmeasured`; coverage never claims exactness from a mode revision alone. Receipts settled by `reconcileReceipts` after an `unknown` have no measurement and are `unmeasured` by 3.
16. **Stages, reader first, each with its own gate:** (S1) an inert additive migration (empty tables, schema contract), applied only by a separate owner GO; (S2) the admin reader, tolerant of missing tables; (S3) writer, driver counters and frozen-outcome copy, activated by the deploy after the migration with no new flag; (S4) a dated natural readback, handed to AIR-636 without closing it. This ADR authorizes none of them.
17. **Rollback floor.** Code rollback to the current validation-only `main` (or to ADR 0228 code) is safe: the tables are additive, committed rows stay, nothing is reset. Visits during the rollback gap are reported **not measured** by 8 and global totals carry no claim for the gap; reactivation resumes exactly; no gap is ever shown as zero. A rollback below ADR 0228 follows ADR 0228's own floor; the sidecar does not interact with it. No lease, counter, flag or recovery class changes.

## Alternatives considered

- **B. Derive from history rows and receipts.** Only `history` and part of fills/replacements are durable; cannot meet D13. Rejected at concept level by the owner direction.
- **C. Columns on `canonical_producer_run`, incremented with the cursor, lower-bound coverage.** Loses the writer-to-cursor window and every `already`/noop replay; weakens the approved exact D13. Rejected by the owner direction.
- **Global per-mode totals only.** Cannot attribute to a run or pass, give a coverage denominator or a frozen outcome; kept only as the separate lifetime totals (7).
- **A receipt column or a success-measurement queue in `canonical_producer_unit_result`.** Rejected: the receipt table is generic and cannot hold a receipt-less observation; the unit-result table is the failure/retry/freshness contract.
- **A database commit fence (witness) for old writers.** Not adopted: it would add a rollback hazard and an operation; detection by the visit counter gives exact coverage without it. It can be reconsidered if review shows mixed-version detection is insufficient.

## Consequences

- Exact per-field totals independent of crash, cap-flush, yield, retry, replay, successor, repair and handoff, with exact coverage and a distinguishable measured zero.
- One additive migration (effect, observation, pass aggregate, global totals) and a change inside the writer's atomic batch and the driver's slice batch; their statement counts and D1 batch limits must be verified in the slice.
- The driver gains a counter and a `measured` marker but no queue, no new recovery class and no change to failure, retry, freshness, receipts or fences.

## Recovery and migration boundary

Described in 14 to 17. Nothing here runs the Producer, EPG, Discovery, Sync or TMDB, or changes flags, Tasks, Access, R2 or D1. Migration and activation each need a separate owner GO.

## Evidence

- **Concept direction:** [owner approval](https://trello.com/c/zMCtYD8t#comment-6b0c21182fb04fff22de1f5f); [independent Concept Review and recommendation](https://trello.com/c/zMCtYD8t#comment-6b0c2055fb9ce039f275dd8a); [Executor Concept Brief](https://trello.com/c/zMCtYD8t#comment-6b0c12dc0d96b016c1202e53).
- **Design review:** [independent review of PR #1136 at `7189792`](https://github.com/vladimino/iptv-watchlist/pull/1136#pullrequestreview-6103934179) (HOLD; its three blockers are addressed in 3 to 17).
- **Implementation:** none; [AIR-701](https://trello.com/c/0BGqFZaW) delivered validation only.
- **Dated verification:** not recorded; offline code reading of `main` on 2026-11-29.
- **Uncertainty:** that the writer bumps the Film revision on every provenance or standing change (needed by 5); the exact batch statement budget; the exact attribution of `first_pass_no` for effects settled by readback; whether pruning (13) needs its own addendum.

## Follow-ups

Proposed independent slices after Accepted and owner GOs: migration plus schema contract; admin reader; writer sidecar, observation and precedence paths with driver counters and the frozen-outcome copy, with the real applier-to-driver-to-durable-to-admin regression (applied, refusal-only noop, `already`, forced cap-flush, crash before/after writer and cursor commits, successor, repair, malformed, lost fence, off/enforce/hold, mixed-version); natural readback for [AIR-636](https://trello.com/c/0jJADYxg). Maintained contracts updated in those slices: `docs/reference/data/producer-driver.md`, `d1-schema.md`, `migrations/README.md`, `docs/reference/domain/events.md`, the admin settings contract, observability architecture and dated evidence.
