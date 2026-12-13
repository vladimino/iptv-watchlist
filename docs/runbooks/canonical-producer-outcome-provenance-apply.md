# Canonical Producer outcome measured-freeze payload schema: admission, exact GO, apply and readback (numbered package 0072, AIR-727, applied 9 Dec 2026)

> **Current delivery policy (13 Dec 2026):** this runbook records the historical operation and its approval sequence. Do not reuse its generic pre-merge apply-GO requirement for new migrations. Follow the [current global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068): an owner-assigned, technically ready migration is delivered without a separate merge GO; the exact apply GO is required before execution. Historical pins, actual approvals and domain-specific operational holdpoints remain unchanged.

**Status:** **applied to production D1 `iptv` on 9 Dec 2026 14:16:53 UTC (v71 to v72), see the [apply evidence](../evidence/d1-migration/air-727-0072-apply-2026-12-09.md); the text below is the preparation record and the plan it followed.** Prepared 9 Dec 2026 against a complete version 71 (the actual chain head: numbered 0071 applied) as the numbered file [`migrations/0072_canonical_producer_outcome_provenance.sql`](../../migrations/0072_canonical_producer_outcome_provenance.sql) ([AIR-727](https://trello.com/c/Cm3N2hHa), ADR 0244 decision 20; the writer/reader code is already merged and serving inertly since [PR #1364](https://github.com/vladimino/iptv-watchlist/pull/1364): on this schema's absence the outcome probe proves the legacy shape and payloads stay NULL/unknown). **Current state:** the number 0072 was assigned by the owner ([decision](https://github.com/vladimino/iptv-watchlist/pull/1385#issuecomment-7553617905); no separate cross-stream Controller admission or second sign-off) and the apply ran under the exact owner L3 GO ([GO](https://github.com/vladimino/iptv-watchlist/pull/1385#issuecomment-7551153780)) after merge and verified post-merge CI/CD, executed by the Executor and independently accepted by the domain Controller ([D3 closure and verification](https://trello.com/c/Cm3N2hHa#comment-6b19680e25fbcac88584e7f1)). The rest of this runbook is the preparation record and the plan the apply followed; its template and recompute rules apply to a future package only through the same owner assignment and GO. A deploy applies nothing. D3's EPG payload schema is applied; D4 activation (AIR-729) and the AIR-738 release stay separate gates.

## The prepared bytes and the window

| Pin | Value |
| --- | --- |
| File | `migrations/0072_canonical_producer_outcome_provenance.sql` |
| File SHA-256 | `aa9f5abe0ad41bcf68da889dd243c9b0a0e399378577f3fac2bed0adc00e07da` |
| File blob | `08f860ee9051e83b13cc331f35f423706886b4c1` |
| Statements | 5: one guard INSERT, 1 `ALTER TABLE ... ADD COLUMN`, 1 `CREATE INDEX`, 1 `CREATE TRIGGER`, 1 version UPDATE |
| Manifest SHA-256 (`--window v71`) | `7f27bcc79a17ea2df6c0eb878ea8380e498126d65dab4f3c25519d65ec950cf0` |
| Reference SHA-256 (`scripts/d1-migration-window-v71-reference.json`, 722 definitions at v71) | `f343f580104bd611e904c0aee9d10aa26a4162fda7faba7d6768d85b7e0bd2de` |
| Operator SHA-256 (at preparation) | `4815f168cbcf0175cf8d82cac13bf845bc5070749f62b4e6d38158c4f4d51195` |

The operator digest is that of the operator file at the time of this preparation; the GO names the digest the Controller's `--status` prints at the admitted head, which every later change to the shared operator moves. A moved predecessor or number changes the file bytes and therefore every pin above.

## What the file is

It follows a complete version 71 and refuses anything else before it creates an object (the guard inserts `schema_contract` id 0, which the id check rejects). It adds exactly three objects to the existing `canonical_producer_outcome` table and writes no row:

1. `provenance_json TEXT` (nullable, JSON-valid when present) — the measured-freeze payload `{"v":1,"cumulative":…,"previous":…}` computed by SQL inside each terminal outcome INSERT (see the [schema contract](../reference/data/d1-schema.md#canonical-producer-outcome-outbox-schema-v38-adr-0208-accepted-applied-24-nov-2026)).
2. `canonical_producer_outcome_lineage` index on `(programme_run_id, input_generation, at, id)` — the bounded lineage report window.
3. `canonical_producer_outcome_provenance_immutable` trigger — the payload never changes after insert; delivery still moves only its own columns.

Every historical row keeps `provenance_json = NULL` (unknown coverage, never backfilled, never read as zero). The `schema_contract` version never goes down. Offline proof: `tests/film-enrichment-d3-measured-writer.mjs` §8 (real outcome paths on a pinned v71 fixture plus the numbered file) and §13 (populated-predecessor preservation, refusals, probe verdict shapes, the 8 → 10 object count), and `tests/d1-migration-window-v71.mjs` (the window) — [dated evidence](../evidence/d1-migration/air-727-outcome-payload-candidate-2026-12-08.md).

## The window (`--window v71`, class: compatible additive)

The single-file window v71 of `scripts/d1-migration-window-production.mjs` (base 71, end 72, target 72) follows the compatible-additive single-file pattern of the v69 window (0070), **not** the v70 Catalog Enrichment quiet/serving attestation rules: no quiet proof, no flag attestation, no serving attestation, no new framework. The operator does not infer the rollout floor (below); the Controller records it in the GO. It reads only:

- the schema contract and the full schema-definition chain against the pinned reference (the one accepted AIR-873 `canonical_producer_chain` alternate carried unchanged, nothing broader);
- the outcome facts: presence of the payload column, the lineage index and the immutability trigger, the total row count (reported, **never compared**), and a bounded retained-row sample;
- the `measure_gate` row (it must read `off` and is compared before and after).

The retained-row sample is the first 200 outcome rows by rowid, fixed once and re-read on exactly that bound (the table is append-only: its no-delete trigger keeps the first rows in place). It is compared by rowid and every immutable column (all columns except the delivery-owned `state`, `attempts`, `next_attempt_at`, `delivered_at` and the new payload), and every sampled row must read `provenance_json IS NULL` after the apply (zero backfill). Legitimate online producer inserts and delivery updates around the atomic DDL are not drift: they never stop the window and never make a committed apply uncertain.

## Admission (mechanical derivation, at owner assignment)

1. The responsible stream confirms the next free number `NNNN` and the actual predecessor version `P` against the live shared chain; the owner assigns the number in the exact operation approval (0072 and v71 for this package). No advance reservation.
2. If `NNNN`/`P` differ from 0072/71: rename the file, change only the guard predecessor, the bump, the note and the header to `P`/`P+1`, and recompute the window (`V71_*` → `V<P>_*` base/end/target/step, regenerate its reference with `node scripts/d1-migration-window-reference.mjs --v<P> --write`, and the window test). `tests/film-enrichment-d3-measured-writer.mjs` §8/§13 read the numbered file; **the predecessor fixture stays pinned** to the complete version `P` (the chain prefix through the predecessor, never the moving head).
3. Recompute every pin above from the admitted bytes and re-run `tests/d1-migration-window-v71.mjs` and the D3 test.
4. Present the exact GO below (filled with the admitted pins) to the owner **before** the numbered merge.

## Exact owner GO (template, filled at admission)

> GO AIR-727 outcome payload schema: apply `migrations/<NNNN>_canonical_producer_outcome_provenance.sql` (SHA-256 `<file-sha256>`, blob `<file-blob>`) on production D1 `iptv` (exact UUID `<uuid>`) at schema v<P> via `node scripts/d1-migration-window-production.mjs --target iptv --window v<P> --apply --through <P+1> --start <P> --confirm apply --manifest-sha256 <manifestSha256> --operator-sha256 <operatorSha256>` (reference pin `<reference-sha256>` of `scripts/d1-migration-window-v<P>-reference.json`), one atomic batch with bookmark evidence; the serving-version condition below recorded by the Controller; gate stays `off` (`measure_gate` untouched), no backfill, no other migration, no quiet window or fence. STOP on any refusal or uncertain readback.

## Prerequisites (checked live, immediately before the GO is used)

1. `node scripts/d1-migration-window-production.mjs --target iptv --window v<P> --status` reports `decision: apply`, the predecessor version `P`, and the admitted manifest, operator and reference pins named in the GO (the window operator's own status contract; there is no separate migration-hash flag).
2. Live read: `schema_contract.version = P` (one row); `canonical_producer_outcome` exists without `provenance_json`; neither the lineage index nor the immutability trigger exists; the downgrade trigger is present; `measure_gate = off`.
3. **Rollout floor.** The compatible-additive class needs no global quiet window and no new fencing mechanism, but it is **not** harmless to every old version: a pre-#1364 Worker (`aee5810b:src/canonical-producer-events.js:109-129`) counts the `canonical_producer_outcome%` objects and accepts only exactly 8 (table, pending index, six triggers); the two added objects make 10, the probe verdict is `invalid`, and `src/canonical-producer-workflow.js:855-859` stops the chain on it. The #1364 probe (`readOutcomeSchemaDetail`) accepts both shapes. So at execution record, from the ordinary deployment record, (a) the serving Worker version is #1364-compatible (or later) at 100%, and (b) every nonterminal EPG Producer Workflow instance runs a #1364-compatible version; a genuinely incompatible active instance, if one exists, is excluded or drained by the normal deployment path (not a global quiet window). An already-running compatible execution that cached the legacy capability may still insert a NULL payload, which is honest unknown; no gate is added for that. The column is nullable and every compatible writer's INSERT either names it (payload computed) or omits it (NULL), before and after the apply.
4. `main` carries the same numbered-file bytes (blob and SHA-256 above).

## Apply and readback

One atomic batch through the window operator (never hand-split, never retried blindly). The operator's own readback (and the independent one) checks:

- `schema_contract.version = P+1` (one row) and the exact schema fingerprints against the pinned reference (`chain.verified`).
- `pragma_table_info('canonical_producer_outcome')` lists `provenance_json` as nullable `TEXT`; `sqlite_master` holds `canonical_producer_outcome_lineage` and `canonical_producer_outcome_provenance_immutable` with the pinned SQL.
- Preservation is checked for the **retained pre-existing rows by identity**: the sample's rowids and immutable fields are identical to the before-image and every sampled `provenance_json IS NULL` (zero backfill). Online producer activity is legitimate around the atomic DDL, so readback does **not** require an unchanged total outcome count or unchanged delivery columns; natural appends (new rows, possibly with a payload) and delivery updates are allowed.
- `measure_gate` still `off` with an unchanged revision, the recovery bookmark recorded, and exactly one atomic batch applied.
- The deployed code's probe now proves the payload shape (`readOutcomeSchemaDetail` → `{verdict: 'active', payload: true}`); a partial shape would read `invalid`, never silently legacy.

Typed refusals stop the operation with nothing applied (`already_applied`, `partial_schema`, `predecessor_unverified`, `start_mismatch`, `baseline_not_inert`, `intervening_write` … in the window operator's vocabulary); a proven statement rejection with the state read back at `P` is `statement_failed`; anything unclear is `write_uncertain` with no retry — STOP and take it to the owner, never complete a partial schema by hand.

## Rollback

Forward-only. After the apply, a code rollback is safe **only to versions that understand the new probe shape** (#1364 or later: explicit column lists, `readOutcomeSchemaDetail` accepts the legacy and the payload shape, NULL payload reads as unknown coverage). Rolling back to a pre-#1364 version is **not** safe: its 8-object probe reads the 10-object schema as `invalid` and stops the EPG Producer chain. Removing the column or trigger needs a new numbered migration with its own owner GO (not planned); the immutability trigger can be dropped only by such a migration.

## What this does not authorize

No gate flip (D4/AIR-729 stays a separate owner gate), no backfill of historical payloads (they stay NULL/unknown forever), no AIR-738 episode schema, no producer run, flag, Task or Access change, no number reservation, no apply. Offline cost evidence (local SQLite stand-in, a measurement not a threshold): the apply over 5,001 pre-existing outcome rows took tens of milliseconds in `tests/film-enrichment-d3-measured-writer.mjs` §13; production `rows_written` is read from the operator's apply report/account telemetry at apply time.
