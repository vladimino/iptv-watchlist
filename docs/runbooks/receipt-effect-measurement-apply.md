# Receipt effect measurement schema, migration 0063: prerequisites, readback, gate order and forward-only rollback (applied 7 Dec 2026 under AIR-873); gate flip preparation (node D4)

**Status:** delivered by [AIR-725](https://trello.com/c/0ifXMIaN) (node D1 of [ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), Accepted 5 Dec 2026). The file was **applied on 7 Dec 2026 at 12:28 UTC** inside the shared AIR-873 window (checkpoint C, one owner L3 GO; [evidence](../evidence/d1-migration/air-873-window-v58-apply-2026-12-07.md)), with the measurement gate left `off`; no repeat apply is needed or allowed. A deploy applies nothing, and the present state is read live (`schema_contract`), never from this paragraph. **This runbook authorizes no new operation**: the gate switch (node D4) stays a separate owner operation. The writer (node D3, [AIR-727](https://trello.com/c/Cm3N2hHa)) is delivered inert: scoped writers classify every receipt (measured in an active mode, `unmeasured/mode_off` while the provenance mode is `off`, measured zero for a call without metadata), the exact settle is enabled capability-gated, and the reports are receipt-derived reads with EPG freezes stored by SQL in the terminal outcome's own batch (the `provenance_json` payload on the existing outcome row is migration 0072, **applied to production on 9 Dec 2026 at 14:16 UTC** under the exact owner L3 GO, [evidence](../evidence/d1-migration/air-727-0072-apply-2026-12-09.md); payloads exist only for outcomes written by the deployed writer after that apply, every earlier row keeps NULL/unknown and is never recomputed from caller timestamps); with the gate `off` nothing is enforced, and on a pre-0063 schema the writer and settle keep the legacy byte-for-byte path. Rollback stays gate-first (below): clear the gate, then roll the code back; rows written by the D3 writer in the meantime keep their classification and remain readable as measured/settled/unmeasured coverage, never rewritten. The D2 operator (below) is kept as the record of the single-file procedure.

## The approved bytes

| Pin | Value |
| --- | --- |
| File | `migrations/0063_receipt_effect_measurement.sql` |
| SHA-256 | `ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544` |
| Git blob | `42245dd717eb39a8746bbaa583c437a6ffefc130` |
| Statements | 36: one guard INSERT, 27 `ALTER TABLE ... ADD COLUMN`, 2 partial indexes, 5 `CREATE TRIGGER` (four new plus the `schema_contract_no_downgrade` re-assertion) and the version UPDATE |

These pins are recomputed from the merged file before the GO. If another migration lands first, the file is renumbered and re-pinned before merge; the GO names the merged number and the predecessor version. Once applied, the bytes and number are immutable.

## What the file is

It follows a complete version 62 and refuses anything else before it changes an object (the guard inserts `id` 0, which `CHECK (id = 1)` forbids). It requires the three tables (`canonical_write_receipt`, `canonical_revision`, `film_metadata_provenance_control`), `operation_key` present, `measure_state` absent, the eight named existing triggers present and none of the new objects. The version becomes 63 and never goes down.

It is **inert**: it creates no table, writes no row and backfills nothing; every historical receipt keeps NULL in all 23 columns (unknown legacy coverage, never zero). The control gate ships `off`, so every existing writer, including the plain BUMP and the unchanged applied UPDATE, keeps working. Column, trigger and rule details: [D1 schema contract](../reference/data/d1-schema.md#receipt-effect-measurement-schema-v63-adr-0244-part-t-accepted-not-applied).

## Prerequisites (checked immediately before the GO is used)

1. Owner GO naming the file pins above, the number and predecessor version 62 (given for the shared AIR-873 window and executed once; historical).
2. Live read: `schema_contract.version = 62`; the three tables exist; `canonical_write_receipt` has `operation_key` and no `measure_state`; `film_metadata_provenance_control` has one row and no `measure_gate` column.
3. No in-flight Worker batch depends on the receipt shape: the applied UPDATE of old code stays valid with the gate `off`, so no quiesce is needed for the apply itself.
4. Repository head on `main` carries the same file bytes (blob and SHA-256 above).

## Readback after an apply

- `schema_contract.version = 63`.
- `pragma_table_info('canonical_write_receipt')` lists exactly the 23 `measure_*` columns, all nullable; `canonical_revision` lists `last_request_id` and `last_request_revision`; the control table lists `measure_gate` (`off`) and `measure_gate_revision` (1, the column default).
- `sqlite_master` holds `canonical_write_receipt_measure_run`, `canonical_write_receipt_measure_gen`, `canonical_write_receipt_measure_insert`, `canonical_write_receipt_measure_shape`, `canonical_write_receipt_measure_witness` and `film_metadata_provenance_measure_gate`, and no new table.
- `SELECT COUNT(*) FROM canonical_write_receipt WHERE measure_state IS NOT NULL` is 0 (the operator checks every one of the 23 columns). **What this does and does not prove:** that no receipt carries a measurement. It is not a row-by-row proof that no legacy field was rewritten. That claim rests on (1) the pinned DDL containing no receipt DML (static, enforced by the operator's statement check), and (2) the offline populated-row equality test (below). No full production row export, per-`request_id` comparison or quiesce is performed live; ordinary writers may add receipts while the apply runs, so counts may only grow.
- `rows_written` of the apply is **unavailable from the operator**: the shared D1 adapter returns no per-batch metadata, and the operator reports `rowsWritten: unavailable` rather than a zero. Read it from Cloudflare account telemetry if needed; it is a measurement, not a threshold.

## Gate order

The gate (`off` / `require`) is changed only by its own owner-approved operation (node D4), never by the apply.

- **Enable:** the measuring Worker (node D3) is deployed and old code is excluded first; then the control row is updated to `require` (a gate flip also raises `revision`, so a plan made under the old control revision cannot commit under the new one).
- **Rollback of the gate:** clear the gate (`off`), then roll the code back, never the other way round. While `require`, an old Worker's applied UPDATE of a scoped receipt without a measurement fails atomically and the receipt stays `pending`.
- Flipping the gate in either direction rewrites no receipt row.

## Gate flip, node D4 ([AIR-729](https://trello.com/c/1SPZCI0O)): preparation package (nothing here is a GO)

**Status:** prepared on 9 Dec 2026 as a dormant operator, offline proof and this runbook; **not executed**. The flip `off → require` and its rollback are each a separate, operation-specific owner L3 GO, taken from live state immediately before use. The values in the [dated evidence](../evidence/catalog-enrichment/air-729-d4-gate-flip-preparation-2026-12-09.md) are the starting point of the preparation, never a preflight. No epoch, forced run or historical backfill is part of D4, and [AIR-636](https://trello.com/c/0jJADYxg) natural acceptance stays separate (D4 is not held for it). The live inventory and the exact live GO pins below remain a **later read-only preflight**; they are not a requirement to execute the flip now.

**The operation.** `scripts/measure-gate-production.mjs` reuses the existing control row: no schema migration, ledger, trigger or orchestration. One `UPDATE film_metadata_provenance_control`, a compare-and-set on the exact `(mode, revision, measure_gate, measure_gate_revision)` named by the GO, bound to the exact schema version the preflight verified, with the four 0063 gate/witness triggers required present. It raises `revision` by one (rule of the 0049 triggers) and `measure_gate_revision` by one (0063 gate counter), sets `updated_at` / `updated_by` (the transition metadata) and assigns nothing else: the provenance `mode` is untouched and no receipt, history, field, command or revision row is written (static write set, asserted by the test). One batch, never retried.

| Command | Effect |
| --- | --- |
| `node scripts/measure-gate-production.mjs --target iptv --status` | Strictly read-only (default). Prints the control row, both decisions (`requireDecision`, `rollbackDecision`), the pinned-definition check (`pinnedDefinitions` `24/24`, `missingDefinitions`, `mismatchedDefinitions`), the **append-only** counts and the **observational** counts (below). Sends no batch. |
| `... --target iptv --set-gate require --confirm set-gate --expect-schema-version <V> --expect-mode <M> --expect-revision <R> --expect-gate-revision <G> --operator <token>` | The flip `off → require`. Records the Cloudflare D1 bookmark before (a precondition: without it nothing is sent) and after. The operator token must be unique to this GO: together with the operator's own timestamp it is what attributes a committed row to this operation. |
| `... --set-gate off ...` | The rollback `require → off`, with the pins of the then-live state. Separate owner GO; **gate first, then code**. |

### Schema capability: exact definitions, not names

A name or a version proves nothing about a definition. The operator compares the `objectFingerprint` (type, table, SHA-256 prefix of the normalized `CREATE` text; the same normalization as the AIR-873 window operator) of **24 objects** with the pinned values `PINNED_OBJECTS`: the control, receipt, revision and outcome tables (they carry the added columns, so a column of the wrong shape changes the fingerprint); the two 0063 indexes and the four 0063 gate/witness/shape triggers; the 0049 control guards (`one_way`, `transition`, `no_delete`) and the receipt state-machine guards they extend; `schema_contract_no_downgrade`; the 0072 payload index and immutability trigger; and the append-only guards of `film_metadata_history` and `film_metadata_owner_command` that the readback relies on. `tests/film-enrichment-d4-gate-flip.mjs` asserts that the table equals the pinned chain reference (`scripts/d1-migration-window-v71-reference.json`, base v71 overlaid with step 72) **and** the objects of a database built from the real chain, so it cannot drift silently; it refuses fixtures with a same-name trigger of a different definition, a removed or replaced predecessor guard, a wrong table shape and a duplicated catalog row.

- **Independent full-chain check versus the statement-time guard.** The full-chain proof (every object of the schema against the pinned reference) is the AIR-873 window operator's `--status`; the Controller runs it in the preflight. This operator checks the objects the flip rests on, immediately before the statement and again in the readback. SQL cannot hash a definition, so the statement itself binds the exact **schema version** the preflight verified (every migration raises it; it never goes down) and the presence of the four gate/witness triggers. A definition that changed between the preflight and the statement is therefore refused by the version bind or reported by the readback as `write_uncertain`.
- **Forward versions are explicit.** The pinned version is 72. A later version is accepted only when the 24 objects still carry the pinned fingerprints **and** the GO names that exact version in `--expect-schema-version`; a later migration that changes any of them makes the operator refuse (`schema_definition_mismatch`) until it is re-pinned by its own reviewed change. `version >= 72` alone is never treated as proof of preservation.

### Outcome of the one statement

The state is read back once and compared with the **exact expected transition**: the control row `id 1`, `mode` unchanged, `revision R + 1`, the target gate, `measure_gate_revision G + 1`, **this operation's `updated_at` and operator token**, cardinality one, schema version and the 24 definitions unchanged, and no append-only count lower.

| Readback | Outcome | `writes` / `retry` |
| --- | --- | --- |
| exactly the expected transition (also after a lost or wrapped response: the timestamp and the unique token attribute it to this operation) | `committed` | true / (not applicable) |
| exactly the before image, a known response (a rejected statement or a compare-and-set that matched no row), definitions intact | `not_applied` (or the statement's typed refusal) | false / `retry: false` |
| anything else: a lost or wrapped transport answer with an unchanged state, any other control state (the same gate and revisions with another token or timestamp, an extra revision, a concurrent change), a missing or unreadable control row or readback, a changed definition or version, a lower append-only count | `write_uncertain` with `reason`, the request, `before` and `after` evidence | null / `retry: false` |

`none` is claimed only for the proven zero effect; the Controller reads back an uncertain state and the owner decides. Nothing is repeated, and a new attempt needs a fresh preflight and a GO that still holds.

### Counters: lifecycle decides what is asserted

| Class | Objects | Rule in the readback |
| --- | --- | --- |
| Append-only / immutable (pinned triggers) | `canonical_write_receipt` (`no_delete`), receipts carrying a measurement (immutable once set), `film_metadata_history` and `film_metadata_owner_command` (`no_update` and `no_delete`) | A count never goes down; a lower one is reported as unproved |
| Mutable, observational only | `film_metadata_field` (approved clears and merges, and the 0049 invalidation triggers, delete non-owner rows), `film_metadata_owner_release`, the `canonical_revision` witness count (`revisionsWithWitness`, witnesses only; the revision rows are not counted), the scoped unsettled receipts | Reported before and after, never a pass or fail condition; D6 and ordinary writers run concurrently and a decrease is normal work |

That the flip rewrites no history rests on the static write set (one `UPDATE` of one table, asserted) and the offline equality of every receipt, revision, history, field and command row before and after, not on a monotonic condition over mutable rows.

**What `require` does (proof offline: `tests/film-enrichment-d4-gate-flip.mjs`, `tests/film-enrichment-d3-measured-writer.mjs`, `tests/film-enrichment-d1-measurement.mjs`).** A scoped receipt (origin `epg`, `catalog_enrichment`, `metadata_sync`, `dictionary`; operation `film_facts`, `film_metadata`) cannot become `applied` without a measurement: an old-code batch fails atomically, the receipt does not become applied and no effect of that batch commits. A plan made under the old control revision cannot commit across the flip (the revision fence), the mode-`off` `unmeasured/mode_off` classification included. Measured (zero vector included), settled and unmeasured classifications, and every unscoped writer (`film_sync_state`, other receipt kinds), commit as before. A rollback to `off` rewrites nothing; receipts written meanwhile keep their classification.

### Active-writer compatibility: the evidence boundary (Controller reads, all read-only)

D4's accepted boundary is the **exclusion of older serving writers** before the flip. The database refusal under `require` protects the data (nothing partial, nothing unmeasured); it does **not** by itself prove that an old unit's retry and reconcile path recovers, so an old in-flight unit is never accepted on that basis alone. Each scoped path below needs its own evidence; a path whose evidence cannot be read in full is **unknown, and the flip stops** (or is deferred for that path until compatibility is proven). No global drain, no wait for the D6 catch-up and no arbitrary waiting interval is imposed.

| Scoped path (origin, operation) | Entry points | Evidence of compatibility |
| --- | --- | --- |
| `epg` and `dictionary`, `film_facts` | `iptv-producer` Workflow (`runProducerWorkflow`, chain and retry fences), reconcile `reconcileOwnOrigin` | Producer chain row (`owner_state`, `owner_epoch`, `lease_expires_at`): no live lease of an unproven owner; Workflow instances in the six nonterminal statuses described; the serving deployment pin below |
| `catalog_enrichment`, `film_facts` / `film_metadata` | `iptv-catalog-enrichment` Workflow `drain-<round>` steps (a write needs a live lease and the control generation) | `catalog_enrichment_control` generation and `lease_until`; its Workflow instances in the six statuses described; the D6 catch-up AIR-814 is read like any other instance, not awaited |
| `metadata_sync`, `film_metadata` | `POST /api/sync/metadata` and MCP `epg_sync_step` (HTTP), the `iptv-epg` Workflow `metadataSyncStep`, the hourly cron `scheduled` handler | `epg_orchestration_document` mode `cloudflare` (the HTTP/MCP path answers 409 `external_writer_fenced`), the step lease released or expired, the `iptv-epg` instances described, the cron invocation runs the serving deployment (bounded at 15 min) |
| Direct paths | owner route and merge (unscoped, no receipt: unaffected), the offline operators `scripts/d1-backfill.mjs` and `scripts/offline-import.mjs` | Owner attestation that none is running (an attestation, not a system proof, recorded as such) |

**Method.** (1) Serving Worker: `GET /accounts/{id}/workers/scripts/iptv/deployments`: one version at 100 % traffic, tied to its commit by the CI `Deploy to Cloudflare` job, and that commit contains the D3 measured writer ([AIR-727](https://trello.com/c/Cm3N2hHa)) and the 0072-compatible code (#1364 or later); a split or unproved deployment is a stop. (2) Workflow instances: for the three writer Workflows list **all six nonterminal statuses** (`queued`, `running`, `waiting`, `paused`, `waitingForPause`, `rollingBack`), every page, as in the [activation runbook inventory](film-metadata-provenance-activation.md); describe each instance. (3) Instance version: the instance start time is **not** version proof (the activation runbook says so). If the instance description does not state the code version, compatibility rests only on the table above (fence, lease, epoch, orchestration mode) and on the deployment pin; if those cannot prove it, the path is unknown and the flip stops. (4) Resolution of a unit that might be old: a batch refused under `require` leaves its receipt unapplied (offline: `unknown`, replanned by compatible code through the existing reconcile replay); that is a safety net, and the Controller states per path, from the code and evidence, how it recovers without a terminal loss, or defers the path until compatibility is proven. (5) The D6 catch-up is active and is not interrupted: read its Workflow version like any other instance and check that no other manual gate (an enable, a rollover, an apply) runs in the same minutes.

**GO envelope (a GO that lacks any item is not a GO).** The owner names: the operation (`off → require`) and target `iptv`; the exact command with its pins (`--expect-schema-version`, `--expect-mode`, `--expect-revision`, `--expect-gate-revision`) and the unique operator token; the pinned serving deployment (version id, commit, `created_on`); the merged commit of the operator; the dated preflight evidence including the table above; the stop conditions below. Immediately before the statement the Controller repeats the live read: pins, deployment, instances and `--status` decision `ready`.

**Short no-deploy window and stop conditions.** From that recheck to the readback no CI/CD run on `main` whose `Deploy to Cloudflare` job is **queued or in progress** (a queued job is part of the window), no owner operation on Film metadata, no schema apply. STOP, name the gap and let everything else continue on: any typed refusal; a changed pin or a deployment other than the pinned one; a split-traffic or unproved deployment; an unreadable or unknown evidence item of the table above; an unreadable control, deployment or instance state; a proven partial-effect risk of an active writer. A `write_uncertain` result is read back by the Controller and the owner decides; nothing is repeated.

**Rollback (separate owner GO, gate first).** `--set-gate off` with the then-live pins returns the gate to `off`; it rewrites no row and the history stays. Only after that may the code roll back, and only to a 0072-compatible version (#1364 or later): rolling the code back **before** clearing the gate leaves the old Worker's scoped applied UPDATEs refused. The rollback is exercised offline (`require → off`, the legacy batch commits again). Production rollback is never automatic.

**Accounting readback after the flip (no data audit).** `--status` again: gate `require`, `measure_gate_revision` `G + 1`, `revision` `R + 1`, `mode` unchanged, append-only counts not lower, definitions `24/24`. New scoped receipts then carry a classification (`measured`, `settled`, `unmeasured`), read through the existing Admin lifetime view; historical receipts keep NULL (unknown legacy coverage, never zero). Natural coverage evidence is the criterion of [AIR-636](https://trello.com/c/0jJADYxg), after D4.

## Rollback of the schema

Forward-only. A deploy rollback reverts no D1 object. Removing or changing a column or trigger needs a new numbered migration with its own owner GO. Because every new column is nullable and the gate is `off`, leaving the schema applied is harmless to all existing code.

## Operator

`scripts/receipt-effect-measurement-0063-production.mjs` ([AIR-726](https://trello.com/c/vohj09bc), node D2) was **dormant** until the shared window: merging it authorized nothing. It pins the exact bytes above independently of the argument the caller passes. The apply itself was done by the shared `--window v58` operator (AIR-873), so this single-file operator is not run.

| Command | Effect |
| --- | --- |
| `node scripts/receipt-effect-measurement-0063-production.mjs --target iptv --status` | Strictly read-only (default). Prints the pins, the live `schema_contract`, per-object counts (`receiptColumns` 0/23, `revisionColumns` 0/2, `controlColumns` 0/2, `indexes` 0/2, `triggers` 0/4), the predecessor checks, the bounded before-image counts and the `decision`. Sends no batch. This is the dry-run: `decision: apply` means the guard would pass. |
| `... --target iptv --apply --confirm apply --migration-sha256 <SHA-256 from status>` | One atomic D1 batch of the 36 statements of the unchanged file, then an independent readback. Never split, never retried. |

Typed refusals (nothing is sent): `already_applied` (version 63 with all 36 objects: a second apply is refused), `partial_schema` (any new column, index or trigger while the version is not 63, or version 63 without all of them, including `measure_state` present below 63), `predecessor_incomplete` (version below 62, or a missing predecessor table, `operation_key` or one of the eight named triggers), `schema_unexpected` (a version above 62 without partial objects), `control_row_unexpected` (not exactly one control row), `migration_not_approved` / `migration_sha256_mismatch`. Failure answers: `statement_failed` only for a proven statement rejection with the state read back unchanged at 62; anything unclear is `write_uncertain` with `retry: false` and the operator stops. A partial schema is never completed by retry or by a hand-written fix-up; it is a concrete issue for the owner.

Readback of the operator (bounded live observations, not a data audit): version 63; the 23 + 2 + 2 columns exist **with the promised shape** (type, nullability and default read from `pragma_table_info`: nullable `TEXT`/`INTEGER` measurement and witness columns; `measure_gate` `TEXT NOT NULL DEFAULT 'off'`, `measure_gate_revision` `INTEGER NOT NULL DEFAULT 1`); two indexes and four triggers present; the eight predecessor triggers still present; exactly one control row; every `measure_*` column of every receipt NULL (`receiptsWithMeasurement` 0) and no revision witness; control `mode` and `revision` unchanged with `measure_gate` `off` and revision 1; receipt and revision counts never lower than before; `PRAGMA foreign_key_check` clean. The before-image is deliberately bounded to counts and the single control row; receipt rows are not listed or copied.

**What is proven where.** *Static:* the approved bytes contain no receipt DML. *Offline, populated:* `tests/receipt-effect-measurement-0063-production.mjs` applies the real operator to a v62 database with receipts in every state (scoped and unscoped operations, film and person targets), revision rows and a non-trivial control row, and asserts that every pre-existing field is equal afterwards, that every new column is NULL, that the gate is `off`, and that an unchanged legacy writer (pending insert, scoped applied UPDATE without a measurement, plain revision bump) keeps working; regression cases prove that a lost receipt, a stray measurement, a stray witness, a moved control revision and a wrong column shape each end as `write_uncertain`. *Live:* only the bounded observations above.

**Recovery evidence on every apply outcome (no secrets).** The operator records the before bookmark before the batch (a precondition: without it nothing is sent) and returns, for success and for every failure after the apply started, an `evidence` object: `bookmarkBefore`, the verified target identity (`databaseId`, `databaseName`), `migrationSha256`, `approvedGitBlob`, `statements` and `rowsWritten`. `--status` reports the verified resource identity (`target`) and observes no bookmark, so it claims none. Any uncertain outcome carries `retry: false`; a lost response or a failed readback is one write attempt, never repeated.

The operator does not change the gate, run a producer, backfill, or apply any other migration. Rollback stays forward-only (see above). Offline proof: `tests/receipt-effect-measurement-0063-production.mjs` (real migration chain; refusals, apply, repeat, partial states, lost response, strict reads).

## Preflight for the L3 GO (checked live, immediately before use)

1. `--status` on `iptv` reports `decision: apply`, `schemaVersion: 62`, the pins above and `approvedSha256Match: true`.
2. `main` carries the same file bytes and the operator at the merged commit; the serving Worker version is read and recorded.
3. The Cloudflare D1 bookmark before the apply is recorded (the operator records it); no ordinary quiesce is needed (see prerequisite 3).
4. The GO names the file, SHA-256, blob, the merged number 0063 and predecessor version 62. If production is not at 62, the real earlier apply gates (for example migration 0062, [AIR-720](https://trello.com/c/yO6f8omz)) come first under their own GOs; this operator refuses and never applies them.
