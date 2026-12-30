# ADR 0324: Fingerprint schema 2 adds three plot mechanics and makes every schema 1 fingerprint stale

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** [owner decision, 2026-12-30](https://github.com/vladimino/iptv-watchlist/pull/2544#issuecomment-8210531054)  
**Related work:** [AIR-1283](https://trello.com/c/EsFSIJ11)  
**Supersedes:** None  
**Superseded by:** None

## Context

The owner chose to add exactly three values to `plotMechanics`: `world_discovery`, `causal_mosaic`, `hidden_design`. No other field, dimension or value changes. The change must be one transition, made before the mass prediction recalculation, and fingerprints the Worker executor ([ADR 0318](0318-the-worker-computes-predictions-on-workers-ai.md)) wrote under the old rules must be generated again, not reused.

[ADR 0035](0035-selective-fingerprint-transition-compatibility.md) already defines how a vocabulary value is added: a new `fingerprintSchemaVersion` with a declared transition. Without one, stored fingerprints stay current and are reused. A stored fingerprint has no producer field, and no transition selector can name a producer.

## Decision

1. **Schema 1 → 2** on the `fingerprint_schema` axis: one `value_added` change on `plotMechanics` with the three values, **scope `global`**. Every schema 1 fingerprint, from any producer, is stale and is generated again when its Film is recalculated. The mechanism and its rules are those of ADR 0035.
2. **No producer identification.** Schema version 1 is what marks a fingerprint as written under the old rules. No new column, marker, reuse rule or D1 migration.
3. **The executor reads research again.** It ships the new vocabulary with a new executor prompt version, which is part of the stored research input digest. Stored facts from earlier executor prompts, and the sources attributed in them, are not carried into a schema 2 fingerprint.
4. **One release, before the recalculation.** The vocabulary, the declaration, the executor prompt and every place that pins schema 1 ship together (a missed one would rate each new fingerprint as of an unsupported schema). The mass recalculation starts only after that release is deployed.
5. **Unchanged:** the fingerprint prompt and prediction prompt versions, and the frozen schema 1 vocabulary base of ADR 0035.

**Not decided here:** activating the executor, starting the recalculation, and whether the three mechanics improve accuracy. The evidence shows how often a probe found them, not a gain.

## Alternatives considered

- **Add the values without a new schema version.** Smallest, but schema 1 fingerprints stay current and are reused, and ADR 0035 is broken.
- **`selective` scope.** Selectors reach Films by mechanic, execution value or genre, not by producer, so some executor fingerprints would be reused.
- **A reuse rule that refuses executor fingerprints only**, keeping ChatGPT ones. Needs a new way to tell producers apart. It saves no executor spend: with the new executor prompt version the research and facts call run for every Film whether or not its fingerprint is reused, and the fingerprint is built in code.
- **A new fingerprint prompt version.** Regenerates the same set, but ADR 0035 puts a new value on the schema axis.

## Consequences

- Fingerprints written through ChatGPT are replaced too, by the executor's model, for every Film it recalculates.
- The transition adds no paid call to a recalculation by the executor. The recalculation itself costs what ADR 0318 records, within its monthly limit.
- A Film that is not recalculated yet keeps its stored prediction, evaluated as stale.
- Every producer must submit schema 2. The `film.id` batch runtime does not compare a run's contract with the code contract at submit or hold, so a run open across the deploy would record Film failures, consume their retry attempts, or commit held schema 1 items. The release either adds that ADR 0035 §6 check or is deployed with no prediction run live.
- Any producer that is enabled at the deploy sees the Films as stale at once, before a mass recalculation is started.
- Predictions made before the deploy are stale again, so recalculating earlier spends twice.

## Recovery and migration boundary

Stored fingerprint and prediction generations are not rewritten or deleted. The executor's stored research is one row per Film and is overwritten as each Film is recalculated; a revert does not bring it back, so it is read and paid for again. A code revert is allowed above the ADR 0035 rollback floor: schema 2 fingerprints are then ahead of the code and are generated again. The current `film.id` runtime does not move a Film back to an earlier generation by itself, so a revert after the recalculation has started costs a second recalculation of the Films already done. This record authorizes no flag, run or data write.

## Evidence

- **Original decision:** [shadow runs and owner decisions, 2026-12-30](../evidence/predictions-vnext-shadow-runs-2026-12-30.md)
- **Implementation:** none; design only
- **Dated verification:** not recorded
- **Uncertainty:** the number of stored fingerprints and their producers were not read from production.
