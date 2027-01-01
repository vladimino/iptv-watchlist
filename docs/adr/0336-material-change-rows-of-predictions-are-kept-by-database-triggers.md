# ADR 0336: the material-change rows of predictions are kept by database triggers

**Status:** Accepted
**Original decision date:** 2027-01-01
**Recorded at:** 2027-01-01
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2698#issuecomment-8290698384
**Related work:** [AIR-1313](https://trello.com/c/Fz1my6UX)
**Supersedes:** None
**Superseded by:** None

## Context

On the `film_id` route a changed year, runtime, synopsis or genres makes a stored prediction materially stale. The Worker found these Films with one pass over every predicted Film. AIR-1313 first reused a finished pass for 60 seconds per database and isolate. That did not meet acceptance: the pass still ran about 0.5 times per page read, with bursts of about 198 passes a minute. Measured read-only on production on 2027-01-01 (schema 127): one pass read 83,519 rows (861 ms SQL) to return 568 differing rows (genres 370, runtime 159, year 30, synopsis 9).

The owner chose the direction "triggers in the database" and assigned migration number 0128. Both are recorded here; the owner accepted this record on 2027-01-01.

## Decision

1. The STRICT `WITHOUT ROWID` table `film_stale_prediction_input (film_id, field, version_id, stored_digest, current_digest)`, key `(film_id, field)`, holds one row per present prediction pointer and material field whose basis digest differs from the current `film_metadata_field.value_digest`. The basis is the one of the pointer's version (`generated_with`, else `observed_baseline`) at `basis_version` 1.
2. It is a derived projection, never an authority. It is a pure function of `film_prediction_pointer`, `film_prediction_basis` and `film_metadata_field`. SQL triggers on those three tables are its only writer; migration 0128 fills it once. No application code writes it.
3. The synopsis language-only excusal of [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) Amendment 2 is not stored. The reader computes it.
4. Once the schema version is 128 or later and the table exists, every reader of the material verdict reads it and reuses nothing across requests.
5. Until then (a partly applied file included, because the file raises the version last), the computed pass and its 60-second reuse on page reads stay as a fallback. They are removed after the apply is accepted; the schema version never goes back.

## Alternatives considered

- Keep the computed pass with the 60-second reuse: delivered, and it did not meet acceptance.
- A projection written by the application writers: every writer of the three source tables, including the invalidation triggers of migration 0049, would have to keep it. Triggers cover them in the same transaction.

## Consequences

- A page read takes the differing rows (568 on 2027-01-01) and, for the synopsis rows, their current text and history, instead of 83,519 rows.
- The verdict is no longer up to 60 seconds late after the apply.
- Every write of a material field, a pointer or a basis also reads the few source rows of that Film and rewrites its rows here.
- This is the persisted state that AGENTS.md "Compute first" asks to justify: indexed computation over the present pointers costs a read of every predicted Film.
- A later migration that rebuilds one of the three source tables must recreate its triggers and refill the table. A change of the material fields or of `basis_version` needs a new migration.

## Recovery and migration boundary

The apply is additive and needs its own owner GO ([runbook](../runbooks/film-stale-prediction-input-0128-apply.md)); this record authorizes no production operation. Code rollback keeps the table and triggers, which older code ignores. If the projection is ever wrong, a new numbered migration refills or drops it; the source tables are unaffected.

## Evidence

- **Original decision:** owner direction recorded on [AIR-1313](https://trello.com/c/Fz1my6UX)
- **Implementation:** the pull request that adds this record
- **Dated verification:** not recorded (offline tests only)
- **Uncertainty:** the reduction of overload refusals on production is not proven

## Follow-ups

After the apply is accepted: remove the computed pass, the 60-second reuse, the `MATERIAL_READ` flag and the schema probe.
