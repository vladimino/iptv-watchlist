# Personal G2 Stage A: frozen inventory, create-only baseline import and delta plan (ADR 0246, AIR-902; offline preparation)

**Status: prepared offline. Nothing here has run against production, and this page authorizes none of it.** It defines the reproducible freeze, the create-only import package, the exact envelopes that an owner GO must name, and the stop rules. The legacy Ratings documents stay the only Personal authority throughout G2; the rollback floor is untouched, no marker is written and no flip happens (that is G3). Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 3, 4, 6, 11 and 14; the planner is the [baseline dry run](personal-baseline-dry-run.md); the target tables are in the [D1 schema contract](../reference/data/d1-schema.md#relational-personal-facts-air-836-adr-0246-node-i1-numbered-0073-applied-10-dec-2026-inert) (applied by G1, [AIR-900](../evidence/d1-migration/air-900-0073-apply-2026-12-10.md)).

## 1. Pieces and their roles

| Piece | File | Does | Does not |
| --- | --- | --- | --- |
| Freeze reads and assembler | `src/personal-baseline-freeze.js`, `scripts/personal-baseline-freeze.mjs` | Lists the exact read-only `SELECT`s of one freeze; assembles their saved rows into the manifest-pinned bundle `planPersonalBaseline` consumes, with freeze provenance (authority generation before and after, document etags and part counts, absent documents). | Read production, hold a database handle or repair anything. |
| Planner (I3, unchanged) | `src/personal-baseline.js`, `scripts/personal-baseline-dry-run.mjs` | Attribution from trusted claims only, accounting `input = attributed + duplicate + pending + conflict + excluded`, floors through the retained comparator, history identity, lineage, keyed Watchlist seed inventory. | Add ordering, a resolver or a second comparator. |
| Import package and runner | `src/personal-baseline-import.js`, `scripts/personal-baseline-package.mjs` | Turns one verified plan into ordered, bounded, **create-only** chunks with digests; classifies a chunk by reading its target rows; runs one chunk with readback before and after; plans the delta between two frozen plans. | Run on its own, replace, ignore or merge a row, write a marker, or import Stage B/C or Watchlist evidence. |

Nothing in the Worker, `build.mjs` or any operator imports these modules (asserted by `tests/personal-baseline-import.mjs`).

## 2. L0: reproducible freeze (read-only; needs its own scoped read approval)

1. Operator prints the statements: `node scripts/personal-baseline-freeze.mjs --print-reads`. Every statement is a `SELECT` (the same predicate rejects anything else). Paged reads are keyset-ordered; the cursor is in bound parameters.
2. A **separately approved** read-only run executes them in this order and saves the raw rows into one `raw.json` (`authorityBefore`, `documents`, `claims`, `watchlist`, then `authorityAfter` last): the ratings authority row, `ratings_document` parts of `letterboxd/facts/links.json`, `letterboxd/facts/conflicts.json`, `letterboxd/facts/scans/films-list.json`, `letterboxd/diary/history.json` and every `letterboxd/facts/films/*.json`; `film_external_id` rows of schemes `letterboxd` and `tmdb`; the Watchlist pointer, snapshots, members, changes and admission ledger. [AIR-901](https://trello.com/c/w6Tjwflo) consumes the same `documents.watchlist` section from the same assembler; there is one freeze, not two.
3. Assemble: `node scripts/personal-baseline-freeze.mjs raw.json --id <manifest id> --at <ISO instant> > bundle.json`.
4. Plan and package offline: `node scripts/personal-baseline-dry-run.mjs bundle.json > plan.json`, then `node scripts/personal-baseline-package.mjs bundle.json --at <ISO instant> > package.json`.

The assembler refuses the whole freeze (typed, nothing guessed): `freeze_unstable` when the ratings authority is not `d1/open` on both sides or its generation moved between the first and last read (a legacy write interleaved: take a new freeze, never patch), `freeze_inconsistent` for non-contiguous parts, mixed etags inside one document, an unparsable document, a malformed row or a Watchlist pointer that names no retained snapshot. A missing optional document is recorded under `freeze.absent` and bundled as `null`; a missing links document is an empty index. `reassignments` is pinned `null` (known absent before the first conversion). The manifest digest (`manifestDigest`) and every section digest are reproducible: shuffled raw rows give identical pins.

## 3. The package

`packageDigest` is the SHA-256 over canonical JSON of `{version, planDigest, manifestId, manifestDigest, at, chunkStatements, chunks:[{no, kind, digest}]}`; each chunk digest covers its statements and expected rows. `at` (the one timestamp written to `updated_at`, `recorded_at` and `created_at`) and the chunk size are inputs, so a different value is a different package; no clock is read.

Rows, in this order (a Film's fact is always followed by its floor in the same batch, because a trigger requires the fact first):

1. `personal_fact` (rev 1) and `personal_floor` per Film and kind, exactly the planner's effective facts and materialized floors (floor parity must read zero or the package is refused: `floor_parity_nonzero`).
2. `personal_rating_history` under the identity `(origin, entry-kind family, observation id, occurrence)`; `rolled_back` kept verbatim; no entry synthesized.
3. `personal_source_observation`: every pending or conflict observation (open evidence, never a fact, so its Film stays `partial` or `conflict`), plus attributed observations that did not become the effective fact and are not already the stored floor row (status `attributed`, so no input is lost from the relational store).
4. `personal_lineage` for every attributed legacy key.

Accounted but **not imported here**: exact duplicates (collapsed, counted), excluded observations (kept with their reason in the plan and in the frozen bundle), history entries that are excluded or in conflict, pending lineage, Diary viewings (Stage B) and Watchlist listing evidence (AIR-901). The package `accounting` block repeats the personal input identity, row counts per table, the chunk count and the measured statement and byte budget.

Every statement is a plain `INSERT` (`verifyPackage` rejects anything else, including `OR IGNORE`, `OR REPLACE` and `ON CONFLICT`). Every batch opens with one guard that passes only while Personal stage A has no recorded flip (marker row absent, or `closed` with `flip_generation` null); an open, held or ever-flipped Stage A refuses every chunk before it writes.

## 4. Chunk states and the receipt

There is **no receipt table**: the target rows are the receipt. `classifyChunk` reads every row a chunk would create and returns exactly one state:

| State | Meaning | Action |
| --- | --- | --- |
| `absent` | none of the rows exists | the chunk may run |
| `applied` | every row exists with the planned content (timestamps ignored; `status`, `reason` and `film_id` of an open observation may have been settled by a later admission outcome) | no-op, count it |
| `partial` | some rows exist, some do not | **stop**; an owner decision, never a retry |
| `conflict` | a row exists with other content | **stop**; list the columns |

`runImportChunk`: verifies the chunk digest, classifies (applied is a no-op, partial or conflict stop), refuses `film_missing` before writing if a referenced Film is absent, commits one atomic batch, then classifies again. A thrown or lost reply is resolved by that readback: `applied_after_error` (the batch landed), or `chunk_failed` with the state `absent` (it did not; the caller decides, nothing is retried here). `verifyImported` re-reads the whole package and returns per-table counts.

## 5. L3 import GO envelope (to be named exactly by the owner; none exists yet)

| Item | Required content |
| --- | --- |
| Inputs | The pinned `bundle.json` manifest digest, `plan.json` digest, `package.json` `packageDigest`, `at`, chunk size and chunk count, each with its SHA-256 as reviewed. The reviewed package is the only executable input. |
| Preconditions (verified live, read-only, immediately before) | Schema version at or above 73 and the 0073 objects present (AIR-900); `personal_stage` has **no row for A**, or a `closed` never-flipped row; no Personal marker of any stage changes; the legacy ratings authority is `d1/open` and its **current generation is recorded** (it is expected to be ahead of the freeze if writers ran: that is the G3 delta, not an error); every Film id in the package exists; the target tables are empty or classify as `applied` chunk by chunk; no concurrent Personal import, drain or window is running. |
| Operator seam | A thin operator that gives `runImportChunk` a database handle with the `prepare().bind()`, `.all()` and `batch()` shape over the approved production transport (credentials per the `iptv-credentials` skill; never printed). It is delivered and independently reviewed **before** the GO; no production transport exists in this delivery. |
| Sequence | Chunks strictly in package order; after each, record `{chunk, digest, outcome}` in the operation log; stop on any thrown refusal. After the last, `verifyImported` and `floorParity` (zero missing, zero older). |
| Authority invariants | No `personal_stage` row written; no flag, Task, Access, R2 or legacy document write; legacy documents remain the only authority; the typed reader still answers `unavailable` for every Film (`stage_not_open`); the compat generation is untouched; no Watchlist or Diary row. |
| Acceptance accounting | Rows per table equal the package `accounting.counts` and the sum of chunk items; `input = attributed + duplicate + pending + conflict + excluded` as printed by the plan; open observations in D1 equal the plan's pending plus conflict observations; floor parity zero; every chunk `applied` on an independent readback; the document digest of what was imported equals the pinned `packageDigest`. |
| Resource budget | The chunk size is a provisional tuning default (40 statements, at most 16 bound parameters per statement), not a provider limit; the measured per-chunk statements and bytes are in the [offline evidence](../evidence/d1-migration/air-902-personal-baseline-import-offline-2026-12-11.md). D1 batch and request limits and the Workers Paid allowance are verified from current provider documentation and account telemetry in the GO; no write-count ceiling is an acceptance threshold. |
| Stop rules | Any `partial`, `conflict`, `film_missing`, `chunk_failed`, digest mismatch, unexpected row count or readback difference stops the run; evidence is recorded before any retry; a lost reply is classified by readback, never repeated blind. |
| Rollback | Before G3 the legacy documents are the authority, so a failed or abandoned import is ignored by every reader (stage closed). Removing imported rows is a **separate**, separately approved cleanup (the schema forbids deleting history rows; reconciliation is a reviewed procedure, not a revert). Code revert does not undo D1 rows. |

## 6. Delta to G3 (verified, nothing applied)

Legacy writers keep running after the freeze. `planBaselineDelta(basePlan, nextPlan)` compares the baseline plan with the plan of a later, fully re-frozen bundle, per keyed row, and prints a digest-bound delta: `unchanged`, `added`, `changed` (a fact or floor replaced by a newer observation: a rev-guarded writer update in G3), `regressed` (an observation moved backwards), `removed`; source observations attributed by a later claim are `settled`, not removed. `safeForCatchUp` is false (blocker listed) for anything removed or moved backwards and for any change to an append-only history row or a lineage target. The catch-up writer, the old-writer drain, parity under the fence and the atomic flip are G3 and are not delivered or authorized here.

## 7. Boundaries

- Offline fixtures only: scratch D1 over the real migration chain; no production count, size or latency is claimed.
- Passing offline tests is evidence for planning, not a GO and not Done. Done needs the reviewed package, the separate L3 GO, the production run, readback and independent Controller acceptance.
- This delivery adds no migration, flag, Task, binding, Access change or production operation.
