# AIR-727: measured receipt writer, exact settle and receipt-derived reports (ADR 0244 node D3), 8 Dec 2026

Offline evidence for [AIR-727](https://trello.com/c/Cm3N2hHa), node D3 of [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted). **No production read and no production write.** The measure gate stays `off` (node D4, [AIR-729](https://trello.com/c/1SPZCI0O), is a separate owner gate); nothing here enables it, backfills history or applies the staged episode schema. Contract: [D1 schema contract](../../reference/data/d1-schema.md#receipt-effect-measurement-schema-v63-adr-0244-part-t-accepted-not-applied); rollback order: [runbook](../../runbooks/receipt-effect-measurement-apply.md).

## Delivered

- `src/canonical-film-writers.js`: `writeFilmFacts` builds its receipt tail AFTER the final plan when `input.measureScope` {origin, operation} selects a scoped operation **and** the actual tables carry the measurement schema (`measureSchemaPresent`) with a provenance control row. Active mode: the seventeen counters are the final plan's counts (a call without a metadata input is the measured zero vector, tagged `no_metadata`); mode `off`: `unmeasured/mode_off` with NULL counters. The revision bump is the witness bump via the one `bumpFor`; every classification carries the live mode/revision fence (the zero vector included). Attribution is bound in the same applied statement: EPG lineage from the producer fence the batch already binds (`run:generation`, plus `:e<epoch>` only for a chain write), C1 `measure_gen` from the producer's lease id only when `attemptGenCapability` proves the column. Without the scope, the schema or the control, the batch is the legacy one byte for byte.
- Callers pass the scope and enable the settle: `applyFilmFacts` and its replay (origin from the receipt), the Catalog Enrichment facts unit (with the lease id the producer now carries on its facts inputs), the metadata-sync facts writer and replay. Unscoped paths (`film_sync_state`, owner route, credits, merge) keep the plain bump/tail and are never blocked by the gate.
- `src/canonical-receipts.js`: a requested `settle: true` is downgraded to the legacy single transition when the measurement schema is absent, in both `receiptedWrite` and `reconcileReceipts`. No evidence producer was added (D0 F1): the real readbacks return a digest only, so the settle separator stays unreachable in production and `content_match_unproven` is unchanged.
- `src/canonical-receipt-measure.js`: `measureSchemaPresent`/`measureGateState` capability probes, `epgLineageOf`/`lineageOfRunKey`, and the receipt-derived reports — `receiptLifetime` (by origin), `epgLineageReport` (per-outcome deltas against the prior outcome of the same lineage, `live − frozen` residual), `episodeProvenance` (disjoint `measure_gen` interval SUM). No freeze, observation or accumulator table.
- `src/catalog-enrichment-episode-d1.js`: the seal stores that interval SUM in `provenance_json` in its own batch (NULL when the interval holds no measured receipt; an incomplete object with unknown/unmeasured buckets beside the measured sums when mixed), and the final Event carries the stored row value. Without the staged episode schema every function still reports `absent` and writes nothing ([AIR-738](https://trello.com/c/Dcbdlf40) held; not numbered or applied here).
- Admin: `GET /api/admin/settings` gains `provenance.receipts` (lifetime by origin + live gate; absent schema is `available:false`, a failed read stays unavailable) beside the existing tick attempts, rendered on `/admin/settings` as its own honest section. Pure read; the GET-write baseline is unchanged in kind.
- Proof: `tests/film-enrichment-d3-measured-writer.mjs` (core suite, registered in `scripts/test-classification.mjs`).

## Acceptance mapping (ADR 0244 decisions 14–21)

| Requirement | Where proven |
| --- | --- |
| Final guarded plan counts in `appliedTail`; witness mandatory in every scoped path | §1 (stored counters equal the writer result vector; witness row binds request+revision), §12 (static enumeration of every `writeFilmFacts` caller) |
| Mode/revision fence for every classification incl. zero vector; stale control refuses whole | §4 (no-metadata zero vector `measured`/`no_metadata`; control-revision race rolls back, receipt unmeasured) |
| Mode `off` is `unmeasured/mode_off`, distinct from measured zero; pre-0063 legacy byte-for-byte | §3, §10 |
| Gate `require` refuses an unclassified scoped batch atomically; unscoped writers unaffected | §3 (legacy batch refused, no partial effect), §5 (`film_sync_state`, `mutateFilm` under require) |
| Exact settle: `settled` only from failed/unknown, pending through `unknown`, false/digest-only refused | §9 through `reconcileReceipts` with synthetic evidence; capability fallback on the pre-0063 schema |
| Measured-unattributed is legal and counted (dictionary, metadata_sync, C1 without the column) | §5, §6 |
| EPG: two lineages disjoint, chain epoch kept in one lineage, late retry is residual, replay stable | §8 |
| C1: interval disjoint across lease generations, seal freeze immutable, late receipt residual | §7 |
| Lifetime: measured/settled/unmeasured/unknown separate; unknown never inside totals | §11 |
| Attempts stay separate from exact effects (decision 21) | Admin `receipts` beside the existing tick `outcomes` (§11 view test) |

## Cost and index evidence (offline, fixture reads)

`EXPLAIN QUERY PLAN` on the section-11 fixture (sqlite3 CLI, raw rows):

- lifetime: `SEARCH canonical_write_receipt USING INDEX canonical_write_receipt_measure_run (origin=?)`
- episode interval: `SEARCH canonical_write_receipt USING INDEX canonical_write_receipt_measure_gen (origin=? AND measure_gen>? AND measure_gen<?)`
- lineage cumulative: `SEARCH canonical_write_receipt USING INDEX canonical_write_receipt_measure_run (origin=? AND measure_run_key>?)`

The tail stays 2 statements (`RECEIPT_TAIL_STATEMENTS`); the witness bump replaces the plain bump statement-for-statement, and the measured variant adds at most one fence statement (the no-metadata case, whose plans are short) and no extra query on the hot path: the writer's capability answer rides the snapshot's existing control read (one `SELECT *` of the singleton control row on every schema; the gate columns are simply absent pre-0063), and the settle probe fires only on the existing-request branch / once per reconcile pass. (An earlier draft probed per write and moved the pinned E6 unit cost by one query; the shipped shape keeps `UNIT_COST` untouched.) Real `rows_written` (including the two partial-index entries per applied scoped receipt) is **not measured offline**; per the Workers Paid baseline it is a measurement at D4 activation, not a threshold. The lifetime read is one indexed pass grouped by the four scoped origins on an owner-only admin read; if its measured cost ever proves too high, a roll-up is a separate decision (ADR 0244 decision 20).

## Limits

- The gate is `off` until D4: enforcement, old-version exclusion and the in-flight flip are D4's proof, not this node's.
- The settle branch is unreachable from today's readbacks by design (F1); it is proven with synthetic evidence through the real reconcile paths only.
- Without the staged episode schema the seal reports `absent` and episode provenance is honest unknown; C1 attribution needs that same unstaged column, so until AIR-738 applies it, C1 receipts are measured and unattributed.
- `film-enrichment-d1-measurement.mjs` §B fails identically on clean `origin/main` locally (row `measure_state` reads back `undefined` through the local sqlite build) — proven pre-existing at the base commit, not this change; exact-head CI is the authority for that file.
- No production state was read: the present gate/mode values are D4's live preflight, never inferred from this report.
