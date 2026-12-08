# Canonical Producer outcome measured-freeze payload schema: admission, exact GO, apply and readback (staged candidate AIR-727, not admitted/applied)

**Status:** prepared 8 Dec 2026 against a complete version 71 (the actual chain head: numbered 0071 applied). The carrier is the staged, unnumbered [`migrations/staged/canonical-producer-outcome-provenance.sql`](../../migrations/staged/canonical-producer-outcome-provenance.sql) ([AIR-727](https://trello.com/c/Cm3N2hHa), ADR 0244 decision 20; the writer/reader code is already merged and serving inertly since [PR #1364](https://github.com/vladimino/iptv-watchlist/pull/1364): on this schema's absence the outcome probe proves the legacy shape and payloads stay NULL/unknown). **This runbook authorizes nothing**: the file reserves **no number**, is not in the active chain and is applied by no deploy. Admission (number + predecessor) belongs to the cross-stream schema Delivery Controller; the apply then needs its own exact owner L3 GO (template below), presented before the numbered merge. Until admitted and applied, D3's full production acceptance is incomplete (the EPG payload capability is the remaining item); code delivery does not depend on it.

## The prepared bytes (staged form)

| Pin | Value |
| --- | --- |
| File | `migrations/staged/canonical-producer-outcome-provenance.sql` |
| SHA-256 | `59f5cc14ee415fcda0acb3d170cb32555e0254e1d9cbe67759e33dfe3c22afa1` |
| Git blob | `01c1a37ea4860905356a968fc8f539e843f9c400` |
| Statements | 5: one guard INSERT, 1 `ALTER TABLE ... ADD COLUMN`, 1 `CREATE INDEX`, 1 `CREATE TRIGGER`, 1 version UPDATE |

These pins are recomputed from the merged staged file before admission. At admission the number and predecessor are re-pinned mechanically (below), which changes the guard/version/note lines and therefore every pin; the GO names the admitted bytes, never these staged ones.

## What the file is

It follows a complete version 71 at preparation and refuses anything else before it creates an object (the guard inserts `schema_contract` id 0, which the id check rejects). It adds exactly three objects to the existing `canonical_producer_outcome` table and writes no row:

1. `provenance_json TEXT` (nullable, JSON-valid when present) — the measured-freeze payload `{"v":1,"cumulative":…,"previous":…}` computed by SQL inside each terminal outcome INSERT (see the [schema contract](../reference/data/d1-schema.md#canonical-producer-outcome-outbox-schema-v38-adr-0208-accepted-applied-24-nov-2026)).
2. `canonical_producer_outcome_lineage` index on `(programme_run_id, input_generation, at, id)` — the bounded lineage report window.
3. `canonical_producer_outcome_provenance_immutable` trigger — the payload never changes after insert; delivery still moves only its own columns.

Every historical row keeps `provenance_json = NULL` (unknown coverage, never backfilled, never read as zero). The `schema_contract` note records the provisional version; the version never goes down. Offline proof: `tests/film-enrichment-d3-measured-writer.mjs` §8 (real outcome paths on a pinned v71 fixture) and §13 (populated-predecessor preservation, refusals, probe verdict shapes) — [dated evidence](../evidence/d1-migration/air-727-outcome-payload-candidate-2026-12-08.md).

## Admission (mechanical derivation, at Controller assignment)

1. The Controller assigns the next free number `NNNN` and confirms the actual predecessor version `P` (the complete chain head at admission; v71 at preparation).
2. Copy the staged file verbatim to `migrations/NNNN_canonical_producer_outcome_provenance.sql`, changing only the guard predecessor, the provisional bump and the note to `P`/`P+1`; delete the staged copy (the 0070/0071 pattern). Because the delete removes the path the offline tests read, `tests/film-enrichment-d3-measured-writer.mjs` §8/§13 are re-pointed in the same change to read the admitted numbered file, **keeping the predecessor fixture pinned** to the complete version `P` (the chain prefix through the predecessor, never the moving head).
3. Add the single-file window to `scripts/d1-migration-window-production.mjs` using the **compatible-additive single-file pattern of window v69** (0069/0070 event-history import: no quiet attestation, no serving attestation), not the v70 Catalog Enrichment quiet-attestation rules: window `v<P>`: base `P`, end `P+1`, one manifest step pinning the numbered file's SHA-256/blob; facts limited to the outcome table (identity and immutable-field samples of retained rows, payload null/non-null counts); the full-schema reference generated from the numbered chain through `P` plus this file on scratch SQLite, with the one accepted `canonical_producer_chain` alternate unchanged; its window test adapted from `tests/d1-migration-window-v69.mjs`. Reuse the existing schema fingerprint and preservation tests; no new framework. Recompute every pin.
4. Present the exact GO below (filled with the admitted pins) to the owner **before** the numbered merge.

## Exact owner GO (template, filled at admission)

> GO AIR-727 outcome payload schema: apply `migrations/<NNNN>_canonical_producer_outcome_provenance.sql` (SHA-256 `<file-sha256>`, blob `<file-blob>`) on production D1 `iptv` at schema v<P> via `node scripts/d1-migration-window-production.mjs --target iptv --window v<P> --apply --through <P+1> --start <P> --confirm apply --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256>` (exact UUID `<uuid>` of the GO, reference pin `<reference-sha256>` of `scripts/d1-migration-window-v<P>-reference.json`), one atomic batch with bookmark evidence; gate stays `off` (`measure_gate` untouched), no backfill, no other migration, no quiet window or fence. STOP on any refusal or uncertain readback.

## Prerequisites (checked live, immediately before the GO is used)

1. `node scripts/d1-migration-window-production.mjs --target iptv --window v<P> --status` reports `decision: apply`, the predecessor version `P`, and the admitted manifest, operator and reference pins named in the GO (the window operator's own status contract; there is no separate migration-hash flag).
2. Live read: `schema_contract.version = P` (one row); `canonical_producer_outcome` exists without `provenance_json`; neither the lineage index nor the immutability trigger exists; the downgrade trigger is present.
3. **Rollout floor.** The compatible-additive class needs no global quiet window and no new fencing mechanism, but it is **not** harmless to every old version: a pre-#1364 Worker (`aee5810b:src/canonical-producer-events.js:109-129`) counts the `canonical_producer_outcome%` objects and accepts only exactly 8 (table, pending index, six triggers); the two added objects make 10, the probe verdict is `invalid`, and `src/canonical-producer-workflow.js:855-859` stops the chain on it. The #1364 probe (`readOutcomeSchemaDetail`) accepts both shapes. So at execution record, from the ordinary deployment record, (a) the serving Worker version is #1364-compatible (or later) at 100%, and (b) every nonterminal EPG Producer Workflow instance runs a #1364-compatible version; a genuinely incompatible active instance, if one exists, is excluded or drained by the normal deployment path (not a global quiet window). An already-running compatible execution that cached the legacy capability may still insert a NULL payload, which is honest unknown; no gate is added for that. The column is nullable and every compatible writer's INSERT either names it (payload computed) or omits it (NULL), before and after the apply.
4. `main` carries the same numbered-file bytes (blob and SHA-256 above).

## Apply and readback

One atomic batch through the window operator (never hand-split, never retried blindly). Readback:

- `schema_contract.version = P+1` (one row).
- `pragma_table_info('canonical_producer_outcome')` lists `provenance_json` as nullable `TEXT`; `sqlite_master` holds `canonical_producer_outcome_lineage` and `canonical_producer_outcome_provenance_immutable` with the pinned SQL.
- Preservation is checked for the **retained pre-existing rows by identity**: for the IDs in the before-image sample, the immutable fields (every column except the delivery-owned `state`, `attempts`, `next_attempt_at`, `delivered_at`) and the rowid are identical and `provenance_json IS NULL` (zero backfill). Online producer activity is legitimate around the atomic DDL, so readback does **not** require an unchanged total outcome count or unchanged delivery columns; natural appends (new rows, possibly with a payload) and delivery updates are allowed.
- Exact schema fingerprints against the pinned reference, `measure_gate` still `off`, the bookmark recorded, and exactly one atomic batch applied.
- `PRAGMA foreign_key_check` is clean.
- The deployed code's probe now proves the payload shape (`readOutcomeSchemaDetail` → `{verdict: 'active', payload: true}`); a partial shape would read `invalid`, never silently legacy.

Typed refusals stop the operation with nothing applied (`already_applied`, `partial_schema`, `predecessor_incomplete`, `start_mismatch`, `intervening_write` … in the window operator's vocabulary); a proven statement rejection with the state read back at `P` is `statement_failed`; anything unclear is `write_uncertain` with `retry: false` — STOP and take it to the owner, never complete a partial schema by hand.

## Rollback

Forward-only. After the apply, a code rollback is safe **only to versions that understand the new probe shape** (#1364 or later: explicit column lists, `readOutcomeSchemaDetail` accepts the legacy and the payload shape, NULL payload reads as unknown coverage). Rolling back to a pre-#1364 version is **not** safe: its 8-object probe reads the 10-object schema as `invalid` and stops the EPG Producer chain. Removing the column or trigger needs a new numbered migration with its own owner GO (not planned); the immutability trigger can be dropped only by such a migration.

## What this does not authorize

No gate flip (D4/AIR-729 stays a separate owner gate), no backfill of historical payloads (they stay NULL/unknown forever), no AIR-738 episode schema, no producer run, flag, Task or Access change. Offline cost evidence (local SQLite stand-in, a measurement not a threshold): the staged apply over 5,001 pre-existing outcome rows took 41 ms in `tests/film-enrichment-d3-measured-writer.mjs` §13; production `rows_written` is read from the operator's apply report/account telemetry at apply time.
