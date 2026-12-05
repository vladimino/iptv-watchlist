# AIR-725: inert receipt measurement schema and offline proof (ADR 0244 node D1), 5 Dec 2026

Offline evidence for [AIR-725](https://trello.com/c/0ifXMIaN), node D1 of [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted). **No production read and no production write.** Nothing here is a GO, an apply or an activation: apply is node D2 ([AIR-726](https://trello.com/c/vohj09bc)), the writer is node D3 and the gate stays `off` until node D4. Contract: [D1 schema contract](../../reference/data/d1-schema.md#receipt-effect-measurement-schema-v62-adr-0244-part-t-accepted-not-applied); exact apply plan: [runbook](../../runbooks/receipt-effect-measurement-apply.md).

## Delivered

- `migrations/0062_receipt_effect_measurement.sql`: SHA-256 `b72a779a36343d77dc8651e705dfc66c90e281524566d1ba51250ed37227bf0a`, Git blob `9868d2901d6178ee40578c7290ed2be6c3772cd8`, 36 statements. 23 nullable `measure_*` columns, the request-id witness on `canonical_revision`, the reversible `measure_gate` and its revision on the control row, two partial attribution indexes, four new triggers; no new table, no row written, no backfill.
- `src/canonical-mutations.js`: `witnessBump` and an optional measurement in `appliedTail`; the plain `BUMP` and the default applied statement are byte-identical.
- `src/canonical-receipts.js`: an opt-in `settle` that writes the `settled` columns, and the `pending -> unknown -> applied` separator for scoped receipts; behaviour for unscoped receipts and for callers that do not pass `settle` is unchanged.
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

## Cost and index evidence (offline)

- The same scoped batch run through the legacy statements and through the measured statements changes the same rows: 5 vs 5 by SQLite `total_changes`, with 2 tail statements in both (`D1_EVIDENCE=1`). SQLite does not count index entries there, so the real `rows_written` (which includes index writes) is **not measured here**; the estimate is two partial-index entries per applied scoped receipt. The real figure is taken at D2 and D3 and is a measurement, not a threshold (Workers Paid baseline).
- `EXPLAIN QUERY PLAN` shows an index search on `canonical_write_receipt_measure_run` and `canonical_write_receipt_measure_gen` for an attributed query and for the NULL (unattributed and unknown-coverage) buckets when the partial predicate is repeated; a lifetime read was proved with `INDEXED BY` because the planner otherwise prefers the `due` index.

## Limits

- Wiring the witness BUMP and the measured tail into the real writers is node D3 and needs migration 0062 applied; D1 proves the statements, the database rules and that unscoped writers are untouched.
- Writing `settled` from reconcile is available behind the `settle` option; D3 turns it on. No evidence producer was added (D0 F1).
- The migration number is the next free one at implementation. Another migration (for example the Person enrichment schema of an open PR, or the D5a migration) may land first; the file is then renumbered and re-pinned before merge and the pins above are recomputed.
- No D1 or R2 production state was read, so no claim is made about the present schema version or flag state.
