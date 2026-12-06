# AIR-725: inert receipt measurement schema and offline proof (ADR 0244 node D1), 5 Dec 2026

Offline evidence for [AIR-725](https://trello.com/c/0ifXMIaN), node D1 of [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted). **No production read and no production write.** Nothing here is a GO, an apply or an activation: apply is node D2 ([AIR-726](https://trello.com/c/vohj09bc)), the writer is node D3 and the gate stays `off` until node D4. Contract: [D1 schema contract](../../reference/data/d1-schema.md#receipt-effect-measurement-schema-v63-adr-0244-part-t-accepted-not-applied); exact apply plan: [runbook](../../runbooks/receipt-effect-measurement-apply.md).

## Delivered

- `migrations/0063_receipt_effect_measurement.sql`: SHA-256 `ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544`, Git blob `42245dd717eb39a8746bbaa583c437a6ffefc130`, 36 statements. 23 nullable `measure_*` columns, the request-id witness on `canonical_revision`, the reversible `measure_gate` and its revision on the control row, two partial attribution indexes, four new triggers; no new table, no row written, no backfill.
- `src/canonical-mutations.js`: `witnessBump` and an optional measurement in `appliedTail`; the plain `BUMP` and the default applied statement are byte-identical.
- `src/canonical-receipts.js`: an opt-in `settle` that writes the `settled` columns and enables the `pending -> unknown -> applied` separator for scoped receipts, each step decided from a re-read of the receipt. Without `settle` (every caller before D3) and for unscoped receipts the move is the single pre-D1 transition, proved on a pre-apply and on a migrated gate-off schema, through both reconcile paths.
- `src/canonical-receipt-measure.js`: the dormant vocabulary (scope, columns, counter vector, capability probe). The Worker does not call it before D3, though `build.mjs` registers it so a later import cannot silently miss the bundle.
- Proof: `tests/film-enrichment-d1-measurement.mjs` (core suite).

## The eleven mandatory tests of D0 section 4.3

| # | Case | Where proven |
| --- | --- | --- |
| 1 | `measured` without the witness, with a wrong request id, or bound to another revision: rejected | witness cases |
| 2 | Plain BUMP with no effect, then `settled` or `measured`: rejected | witness cases |
| 3 | Unrelated later bump, then a stale classification: rejected; the witness is bound to its revision | stale-bump case |
| 4 | Separator with synthetic evidence: `settled` from `failed` and `unknown`, never from `pending`; false, foreign and stale evidence refused; CAS, current attempt and race re-read, through `reconcileReceipts` and the existing-request branch of `receiptedWrite` | separator cases |
| 5 | False `unmeasured/mode_off`, stale control revision, zero vector of a no-metadata call: rejected | fence cases |
| 6 | Overdue `pending` receipt with valid evidence ends `settled` through `unknown`; with none it stays `content_match_unproven` | settle cases |
| 7 | Scope: unscoped writers (`mutateFilm`, `mutatePerson`, owner route, `film_sync_state`, membership, a dual-tail shape) work and are not blocked under `require`; static no-caller checks | scope cases |
| 8 | Old-code batch in flight at the gate flip: whole batch rejected, receipt stays `pending` | `onBatch` flip case |
| 9 | Gate `off` rows read as unknown legacy coverage; flips rewrite no row | gate cases |
| 10 | Compatibility: historical rows preserved, old code works with the gate `off`, and the existing receipt suites run unchanged in the same core suite | preservation cases and `npm test` |
| 11 | Capability branch selected by schema probe, never by filename or version | capability cases |

## Review corrections (independent review of `ec8cb1f`)

- **Total predicates.** Every shape and witness predicate of the migration is wrapped so a NULL operand refuses. Raw updates of a failed and an unknown receipt at the required target revision are refused by the shape rule for exactly one NULL counter, all counters NULL, a non-zero counter and attribution on a settle; the all-zero control is accepted. `unmeasured` with a NULL reason and otherwise valid witness, live off mode and revision is refused; with `mode_off` it is accepted.
- **No settle over a real witness.** A failed or unknown receipt with a witness of this request at exactly `planned + 1` cannot be settled; no witness, another request's witness and this request's witness at another revision keep the historical settle accepted.
- **Opt-in separator with a re-read.** Default behaviour is one transition on both schemas. The enabled path is proved for a race between the two transitions, a same-state new attempt, a lost reply after each commit and an independent actor that already settled, through both reconcile paths. The re-read rules apply to every opt-in scoped settle, including the direct historical settle of an already failed or unknown receipt (lost reply after the settle, concurrent new attempt, independent same-attempt settle confirmed by readback and not rewritten), through both entry points; only a stale `pending` receipt needs the separator.
- **Shared operator.** The Letterboxd historical preflight reads the four stable `canonical_revision` columns by name instead of `SELECT *`, so it runs on the before-apply schema; the test runs the exact statement on a pre-apply and on a migrated schema. No production execution.
- A `pending` receipt that valid evidence would settle ends `settled` only through `unknown`; the DB cannot verify historical evidence, and a later unrelated bump is not proof of no effect (unchanged boundary).

## Cost and index evidence (offline)

- The same scoped batch run through the legacy statements and through the measured statements changes the same rows: 5 vs 5 by SQLite `total_changes`, with 2 tail statements in both (`D1_EVIDENCE=1`). SQLite does not count index entries there, so the real `rows_written` (which includes index writes) is **not measured here**; the estimate is two partial-index entries per applied scoped receipt. The real figure is taken at D2 and D3 and is a measurement, not a threshold (Workers Paid baseline).
- `EXPLAIN QUERY PLAN` shows an index search on `canonical_write_receipt_measure_run` and `canonical_write_receipt_measure_gen` for an attributed query and for the NULL (unattributed and unknown-coverage) buckets when the partial predicate is repeated; a lifetime read was proved with `INDEXED BY` because the planner otherwise prefers the `due` index.

## Limits

- Wiring the witness BUMP and the measured tail into the real writers is node D3 and needs migration 0063 applied; D1 proves the statements, the database rules and that unscoped writers are untouched.
- Writing `settled` from reconcile is available behind the `settle` option; D3 turns it on. No evidence producer was added (D0 F1).
- The migration number is the next free one at implementation. Another migration (for example the Person enrichment schema of an open PR, or the D5a migration) may land first; the file is then renumbered and re-pinned before merge and the pins above are recomputed.
- No D1 or R2 production state was read, so no claim is made about the present schema version or flag state.
