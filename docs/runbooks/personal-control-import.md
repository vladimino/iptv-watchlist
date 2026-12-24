# Personal G2 Stage C: frozen control inventory, create-only import and delta plan (ADR 0246, AIR-911; offline preparation)

> **Retired (AIR-1039). Historical record only; do not run anything on this page.** Stages A, B and C are flipped, so the freeze, package, import, catch-up and flip code this page describes (the `personal-*` modules under `src/` and their operator scripts, except the planner `src/personal-baseline.js` and its dry run) was removed. The text and the code remain in git history.

**Status: prepared offline. Nothing here has run against production, and this page authorizes none of it.** It defines the reproducible freeze, the create-only import package, the exact envelopes that an owner GO must name, and the stop rules. The legacy Ratings documents stay the only Personal control authority throughout G2; no Stage C marker is written and no flip happens (that is G3). Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 6.1 C, 6.4, 10, 11 and 14; the target tables are in the [D1 schema contract](../reference/data/d1-schema.md#relational-personal-control-and-import-state-air-841-adr-0246-node-i5b-numbered-0073-applied-10-dec-2026-inert) (I5b, applied by G1, [AIR-900](../evidence/d1-migration/air-900-0073-apply-2026-12-10.md)). The I5b OPEN writers (`src/personal-control.js`) are not used: they require Stage C OPEN.

## 1. Pieces and their roles

| Piece | File | Does | Does not |
| --- | --- | --- | --- |
| Freeze reads and assembler | `src/personal-control-freeze.js`, `scripts/personal-control-freeze.mjs` | Lists the exact read-only `SELECT`s of one freeze; assembles their saved rows into the manifest-pinned bundle `planControlBaseline` consumes, with freeze provenance (pins and inventory read before and after, document etags and part counts). `collectFreezeRaw(db)` is the read-only collector of the approved run (explicit handle, `SELECT` only). | Read production on its own, repair anything, default a missing input, or hold writers. |
| Planner | `planControlBaseline` in `src/personal-control-import.js` | Translates the frozen documents into planned I5b rows. Accounting `input = imported + duplicate + excluded + pending`. | Call an I5b OPEN writer, invent planned chunk items, or reset reservations / in-flight work. |
| Import package and runner | `src/personal-control-import.js`, `scripts/personal-control-package.mjs` | Turns one verified plan into ordered, bounded, **create-only** chunks with digests; verifies a package by regenerating it from the pinned plan; classifies a chunk by reading its target rows; runs chunks through an import run bound to the approved package; plans the delta between two frozen plans. | Run on its own, replace, ignore or merge a row, write a marker, or import Stage A/B facts or Watchlist evidence. |

Nothing in the Worker, `build.mjs` or any other operator imports these modules (asserted by `tests/personal-control-import.mjs`).

## 2. L0: reproducible freeze (read-only; needs its own scoped read approval)

1. Operator prints the statements: `node scripts/personal-control-freeze.mjs --print-reads`. Every statement is a `SELECT`. Paged reads are keyset-ordered; the cursor is in bound parameters.
2. A **separately approved** read-only run executes `collectFreezeRaw(db, {pageSize})` over an approved read-only transport and saves its output as one `raw.json` (`pins:{before, after}`, `documents`). Order: the **provenance pins and inventory** (ratings authority `ratings_domain_authority`, the Stage C `personal_stage` row if any, and the inventory of document parts, keys and bytes); then **pass one**: the keyset pages of `ratings_document` parts for `letterboxd/facts/scans/diary-identity.json`, `letterboxd/ratings/{run,migration,executor,orchestration}.json` and every `letterboxd/imports/**` key, followed by an order-independent canonical digest of that row set; then **pass two**: the same reads and digest; then the pins and inventory again.
3. Assemble: `node scripts/personal-control-freeze.mjs raw.json --id <manifest id> --at <ISO instant> > bundle.json`.
4. Plan and package offline: `node scripts/personal-control-package.mjs bundle.json --at <ISO instant> > package.json`.

**Guarantee, stated narrowly:** the freeze is a repeatable, scoped observation with refusal on detected drift. It is **not** an atomic snapshot. The assembler refuses: `freeze_unstable` when the pins are absent, the ratings authority is not `d1/open`, Stage C has any recorded flip (open, held, or `flip_generation` set), or any pin, inventory or row-set digest differs between the passes; `freeze_incomplete` when the rows in hand are not exactly the first-pass rows or do not equal the inventory; `freeze_inconsistent` for non-contiguous parts, mixed etags, an unparsable document, a malformed row, a read result of the wrong shape or non-monotonic cursor keys. An absent optional document is recorded under `freeze.absent` and planned as no rows.

## 3. The package

`packageDigest` is the SHA-256 over canonical JSON of `{version, planDigest, manifestId, manifestDigest, at, chunkStatements, chunks:[{no, kind, digest}]}`. `at` is the import timestamp written to `updated_at` / `created_at` of rows that carry one; operational times (reservations, leases, `opened_at`, `committed_at`, `queued_at`, run start/finish) are taken from the documents and preserved.

Rows, in this order (foreign keys and the receipt-count trigger dictate it):

1. `personal_rated_archive`, then `personal_rated_candidate`.
2. `personal_import_intent`, then `personal_import_chunk_item` with `personal_import_chunk_item_fact` in the same unit as their item, then `personal_import_receipt`.
3. `personal_diary_identity`, then `personal_diary_backlog`.
4. `personal_documents_manifest`, then `personal_documents_manifest_key`.
5. `personal_executor`, `personal_orchestration`, `personal_sync_run`.

**Sealed chunks.** Intent documents list lids and `itemsHash`, not planned items. A sealed chunk (intent + receipt) is reconstructed from `receipt.entries`: `planned_json` / `item_digest` are derived from that reconstruction; `items_hash` on the intent and receipt stays the document hash. tmdb / identity / admit are not guessed. After Stage C is open, I5b `openImportChunk` answers `sealed` from a matching receipt plus origin/`items_hash` (the legacy envelope) before per-item digest comparison, so a G2 reconstruction is replayable without inventing live identity. Intent `films` and receipt entry lids must be the same sorted set (`intent_receipt_lid_mismatch` otherwise). **Unsealed intents** (no receipt) are `pending`, not imported. `letterboxd/ratings/migration.json` and `chunks/*.candidates.json` have no table and are `excluded`. Every freeze key must land in imported / excluded / pending; an unclassified `letterboxd/imports/**` leftover (including `registry.json`) is `unclassified_control_document`.

**Documents-manifest.** Legacy keys are `{key}` objects; I5b validates a digest over sorted **string** keys. G2 extracts the strings, keeps only moved-document keys (including listed `candidates.json` keys), sorts them, and stores `inventory_sha256` over `JSON.stringify(sorted strings)` so `validateDocumentsManifest` will accept the rows after C flips. A document digest in object form is recorded as `manifestDigestTranslated`.

**Finished runs.** Schema requires `state = 'running' OR phase = 'done' OR state = 'unknown'`. A finished/error run whose document still says `phase: diary` is stored as `phase: 'done'` (schema translation, not a guessed business outcome).

Every statement is a plain `INSERT`. Every batch opens with one guard, an upsert that evaluates to a failing CHECK unless the `personal_guard` singleton **exists**, Personal stage C has no recorded flip (marker row absent, or `closed` with `flip_generation` null) and the legacy ratings authority is `d1`/`open`. The I5b OPEN writers are not invoked.

Accounted but **not imported here:** unsealed intents (`pending`), `migration.json`, `*.candidates.json`, unclassified leftover freeze keys (`unclassified_control_document`), and malformed entries (`excluded`). Reservations, admitting candidates, running leases and provenance are imported as they stand.

## 4. Chunk states and the receipt

There is **no extra receipt table for the G2 run**: the target I5b rows are the receipt of each package chunk (the I5b `personal_import_receipt` rows are *imported data*, not the G2 runner's receipt). `classifyChunk` reads every row a chunk would create and returns `absent`, `applied`, `partial` or `conflict`. `createImportRun(pkg, plan, {packageDigest})` is the only way to execute. Every run first classifies the entire package: the only admissible shape is applied chunks followed by absent chunks. A Film id named by a planned row must exist (`film_missing`). A post-write readback that cannot be trusted is `chunk_outcome_unknown` (never retried here).

`verifyImported` requires every chunk `applied` and no extra rows in the I5b control tables.

## 5. L3 import GO envelope (to be named exactly by the owner; none exists yet)

| Item | Required content |
| --- | --- |
| Inputs | The pinned freeze receipts, the `bundle.json` manifest digest, `plan.json` digest, `package.json` `packageDigest`, `at`, chunk size and chunk count, each with its SHA-256 as reviewed. |
| Preconditions (verified live, read-only, immediately before) | Schema version at or above 73 and the 0073 objects present (AIR-900); `personal_stage` has **no row for C**, or a `closed` never-flipped row; no Personal marker of any stage changes; the legacy ratings authority is `d1/open`; every Film id in the package exists; the target tables are empty or classify as `applied` chunk by chunk. |
| Stop | `chunk_partial`, `chunk_conflict`, `out_of_order`, `chunk_outcome_unknown`, `film_missing`, a flipped or open Stage C, ratings authority not `d1/open`. Never retry a partial or conflicting chunk. |
| Not this GO | Stage C flip (G3), I5b OPEN writers, S6, retries/reset of in-flight work, Stage A/B import. |

## 6. Delta to G3 (verified, nothing applied)

`planControlDelta(basePlan, nextPlan)` classifies keyed rows (diary lid, backlog lid, archive, candidate, intent, item, fact, receipt, manifest row/keys, executor, orchestration, run id) and the pending/excluded freeze keys. `safeForCatchUp` is false when any already-imported row **or** a pending/excluded key disappeared, except a pending unsealed intent that is sealed in the later plan (intent + receipt present) which is `pending.promoted` and is not a blocker. Concurrent adds and in-place changes are reported, not applied. G3 consumes this ([AIR-912](personal-control-cutover.md)); this card does not flip.

Offline proof: `tests/personal-control-import.mjs`. Evidence: [AIR-911 offline](../evidence/d1-migration/air-911-personal-control-import-offline-2026-12-20.md).
