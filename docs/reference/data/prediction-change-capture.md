# Predictions change capture and old-writer closure (ADR 0245 node P18)

> **Removed (AIR-892). `src/prediction-change-capture.js` and its test were deleted after the cutover; this page is the historical record of the first P18 iteration.**

Status: **dormant, offline, read-only. Superseded in part by the [migration-control contract](prediction-migration-control-contract.md): detection here is not closure, and the decision below that no marker is needed was withdrawn after review (G1-G3 are prerequisites, tracked as cards S1-S3).** Delivered by [AIR-834](https://trello.com/c/efleulCT). Nothing in the Worker, the runner, a route or an MCP tool imports `src/prediction-change-capture.js`; it reads the old authority and writes nothing. It grants no production operation. Contract source: [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 9, 10, 12 and 16 (node P18). Evidence: [AIR-834 evidence](../../evidence/prediction/air-834-p18-change-capture-and-closure-2026-12-05.md). Procedure for the operator that will use it: [Predictions cutover closure runbook](../../runbooks/prediction-cutover-closure.md).

"Old authority" here is the D1 prediction domain as it runs today (ADR 0078, `prediction_domain_authority` in mode `d1`): pointer, lineage and fingerprint rows keyed by a legacy storage key, the queue document (which holds the retry or hold records), leases, runs, stage, manifests and recovery state. P8 shadow-copies it by `film.id`; P11 closes it and flips the marker. Since AIR-892 the Worker has no queue document writer, so no `retry_or_hold` event is produced by one.

## What it provides

| Function | What it does | Cost |
| --- | --- | --- |
| `captureToken(db)` | The **snapshot token**: authority generations, auxiliary generation, stage revision and a digest of the staged items, recovery revision and a digest of the active intents, runner and writer lease tokens and epoch, manifest count, latest run. One `db.batch` (one consistent snapshot). The submit-gate token is never copied: only whether a gate is open and a digest of it | 9 statements, fixed; independent of the catalog size |
| `compareTokens(since, now)` | Which **control families** moved, each by its own existing marker, and the generation delta | no read |
| `enumeratePage` / `catchUp(db, {since, ledger, ...})` | Everything that changed since a token. Control families by marker. Per-Film facts by a keyset merge join against the shadow ledger, one indexed range query per page | rows read are reported (`ResourceMeter`), not capped; no document is decoded per Film |
| `closureReadiness(token)` | Read-only: can the closure begin (no live runner lease, no open submit gate), and which staged rows and active intents it must carry | no read beyond the token |
| `finalFenceGuard(token)` | The compare-and-swap statements P11 puts at the **front** of its flip batch | statements only |
| `validateClosureOrder(trace)` | The cutover order of ADR 0245 (`CLOSURE_PHASES`); the P0 fixture names the same phases and the same catch-up set, and a test pins the equality | pure |
| `CHANGE_FAMILIES`, `OLD_WRITERS` | The inventory below, as data a test can check | none |

## The marker of each family (nothing new was added to an old writer)

| Family (`CATCH_UP_SET` name) | Tables | How a change is seen |
| --- | --- | --- |
| `versions`: pointer, lineage, fingerprint | `prediction_pointer`, `prediction_lineage`, `prediction_fingerprint` | **No per-row marker exists.** Keyset merge join of the old rows (key columns and content hash, never `display_json`) against the ledger's source digest per key. `film_id > ?` and `(film_id, replaced_at) > (?, ?)` use the primary key (`EXPLAIN QUERY PLAN` is a test) |
| `retry_or_hold` | `prediction_queue` (a chunked document) | `queue_generation` moved; the document is decoded **once** per catch-up (`readRetries`), then compared per Film with the ledger. The journal row (`content:true`) carries the exact record as `record_json` (AIR-925 producer repair), so a consumer rebuilds attempts/retryAt/kind/validation without a second read |
| `recovery_revision`, `recovery_intents` | `prediction_recovery_revision`, `prediction_recovery_intent` | the revision, and a digest of the active intents (an intent settles without moving the revision) |
| `stage` | `prediction_batch_stage_head`, `prediction_batch_stage` | the head revision and a digest of the held items (at most 10 rows) |
| `manifests` | `prediction_run_manifest` | create-only: count and latest `created_at` |
| `leases`, `epoch` | `prediction_lease` | the lease token (changes on every lease write) and the epoch inside the runner lease document |
| `profile` (outside the cutover set) | `prediction_profile` | `profile_generation` |

Every guarded write of the main domain bumps `prediction_domain_authority.generation` by exactly one, in the same batch. That counter does not say **which** Film changed, but it gives three facts used here: no movement means nothing to scan (an informational pass then costs two token reads); the number of changed Films cannot exceed the number of steps (a larger number means an out-of-band writer, reported as `unexplainedChanges`); and it is part of the final fence.

## The ledger P8 must keep

`catchUp` takes `ledger.range(family, after, upper, limit)`, returning `{key, digest}` rows with `after < key <= upper` in ascending key order. The key is `film_id` for pointer, fingerprint and retry, and `film_id`, a tab, `replaced_at` for lineage. The digest is `rowDigest(family, row)` of this module over the old row as read. **The ledger rows must be read after the token was captured**; a ledger older than its token would report changes that no generation step explains. A key present in the ledger and absent from the old authority is `removed` (a merge, a cleanup); a key absent from the ledger is `added`; a different digest is `changed`.

Paging is resumable and repeatable: a cursor is `{family, after}`, the result of a page is a pure function of the two sources, and the tests show the same result for page sizes 1, 2, 3, 5 and 200 with no key twice.

## Exactness

A pass reports `exact: true` only when **all** hold: the caller says the old writers are closed (`closed: true`, P11 only), the pass is complete (not stopped by `maxPages`), the retry or hold records were compared, the token read after the scan equals the token read before it, and no change is unexplained. An interim pass of an open authority (P8, P9) is informational, as ADR 0245 decision 16 requires.

`exact` is a statement about the pass. The proof that nothing moved between the pass and the flip is `finalFenceGuard(report.token)`: P11 puts those statements first in the flip batch. Each is `UPDATE prediction_domain_cas SET ok = (SELECT <predicate>) WHERE id = 1`, and `ok` has `CHECK (ok = 1)`, so a moved authority generation, queue or profile generation, recovery revision, stage revision, auxiliary generation, lease token or manifest count rolls the whole batch back. The cure is another catch-up, never a partial flip. Liveness note: the closing run's own lease heartbeats move the lease token and the generation, so P11 renews the lease immediately before the final pass and does not write between that pass and the flip.

## Writers of the old authority (traced, with the guard that stops a stale one)

`OLD_WRITERS` in the module carries the same table; the tests pin the parts that can be pinned.

| Writer | Writes | What refuses a stale instance **inside its own batch** |
| --- | --- | --- |
| `batch_submit_fingerprint`, `batch_submit_prediction` (the only code that writes `fingerprint.json` and `predictions.json`; a source scan pins exactly one call of each) | fingerprint; pointer, lineage, stage row | the **commit guard**: the lease row must still name the run, the epoch and the submit-gate token and must not have expired. After the epoch moves a late submit answers `lease_lost` (HTTP 409) and writes nothing; a guarded batch under a stale epoch is rolled back (`prediction_domain_cas`) |
| `batch_run_and_aux` | run record, source revisions, stage, manifest, outbox | the same commit guard |
| `stop_run_record` | run record | `runNotSupersededGuard` (not the lease) |
| `runner_lease` | the lease | the lease compare-and-swap; the closing run takes this lease, and a start refuses while a live lease exists |
| `retry_settle` | retry or hold records | **only the generation compare-and-swap.** No commit guard: it runs through `mutatePredictionQueue` and `writeQueue` with the plain environment |
| `queue_rebuild` (historical: no caller is left since AIR-892 removed the legacy runner and `queue/reconcile`) | the derived queue; `boundRetryRecords` also **prunes retry records** of Films that left the catalog | only the generation compare-and-swap |
| `profile_publish` | the profile | the generation compare-and-swap |
| `recovery_confirm_cancel` | recovery revision and intents | the revision compare-and-swap |

## Named gaps and the decision about a marker (ADR 0245 decision 16)

Decision 16 says a new marker on an old writer is its own atomic card, with its necessity proven and agreed before P18 is called done. The analysis of the real paths:

- **(Withdrawn after review; see the migration-control contract.) No new marker on an old writer is required for the correctness of the cutover.** Every control family has an existing marker, per-Film facts are enumerated by key and digest, and the final fence is a compare-and-swap on those markers. Nothing here needs a schema change, and none was made.
- **G1: fingerprint occurrences.** `prediction_fingerprint` has one row per Film, overwritten in place. A same-content regeneration is visible as a moved `generated_at`; k regenerations between two observations are indistinguishable from one. The R2 generation record is keyed by hash, schema and prompt, so it does not separate them either. The report gives `fingerprintOccurrences.lowerBound` (changed rows) and the generation delta, never a count. The old authority never retained the occurrences, so exact parity counts what it retained (ADR 0245 decision 9, `unknown_legacy`).
- **G2: retry or hold writers are not stoppable by the lease, epoch or gate.** They carry only the generation compare-and-swap, and a queue rebuild can change them. They are made impossible by the order of the closure (stop issuing, drain in-flight work, then the epoch and the gate) and **detected** by `queue_generation` and the fence guard. A writer that reads the new generation after the closing run's bump can still write; the flip then refuses. This is a liveness cost, not a safety gap, and it is why the final pass runs from a token read immediately before.
- **G3: the existing markers cannot close writers selectively.** The column `prediction_domain_authority.writes` is read by no old reader or writer as a refusal (`open` and `held` both write; a test shows it); `mode` other than `d1` makes **reads and writes** fail closed (`prediction_domain_unavailable`). So the only whole-domain refusal available without a new marker is the total one. If P11 needs readers served while writers are refused, or an old deployment refused selectively after the flip, that needs a **new marker the old writers consult**, which is a separate atomic card with an L2 schema apply, and this record does not create or assume it. Not needed by the design above.
- **G4: cost is rows, not delta.** A pass that scans reads each pointer, fingerprint and lineage row once (reported). A delta-proportional cost would need a per-row change column or a journal on the old tables, which is again an old-writer change and a separate card. The generation short-circuit makes an idle pass free. The measured numbers are in the evidence; no ceiling is asserted.

## Not covered

No production read was made. The mechanism is proven on the real writers over a sqlite D1 stand-in and an in-memory R2; this is offline evidence, not production conformance. Closing, draining, taking the lease, the baseline coverage step, the marker flip and the reopening belong to P11 under owner authorization.
