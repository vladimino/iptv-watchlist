# Personal G2 Stage B: frozen Diary inventory, create-only import and delta plan (ADR 0246, AIR-906; offline preparation)

**Status: prepared offline. Nothing here has run against production, and this page authorizes none of it.** It defines the reproducible freeze, the create-only import package, the exact envelopes that an owner GO must name, and the stop rules. The legacy Ratings documents stay the only Diary history, cursor and removal-queue authority throughout G2; no Stage B marker is written and no flip happens (that is G3, [AIR-907](https://trello.com/c/BsZPOPSe)). Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 6.1 B, 6.4, 8 and 14; the target tables are in the [D1 schema contract](../reference/data/d1-schema.md) (I4, applied by G1, [AIR-900](../evidence/d1-migration/air-900-0073-apply-2026-12-10.md)). The I4 OPEN writers and the I4 pre-flip seams (`src/personal-diary.js`) are not used: G2 is the create-only package runner.

Stage A freeze ([Personal baseline import](personal-baseline-import.md)) is not reused. It already served the live Stage A import and does not read `letterboxd/diary/state.json` or `enrichment/removal-rating-lookups.json`.

## 1. Pieces and their roles

| Piece | File | Does | Does not |
| --- | --- | --- | --- |
| Freeze reads and assembler | `src/personal-diary-freeze.js`, `scripts/personal-diary-freeze.mjs` | Lists the exact read-only `SELECT`s of one freeze; assembles their saved rows into the manifest-pinned bundle `planDiaryBaseline` consumes, with freeze provenance (pins and inventory read before and after, document etags and part counts, Film claims). `collectFreezeRaw(db)` is the read-only collector of the approved run (explicit handle, `SELECT` only). | Read production on its own, repair anything, default a missing input, or hold writers. |
| Planner | `planDiaryBaseline` in `src/personal-diary-import.js` | Translates the frozen documents into planned I4 rows. Accounting `input = imported + duplicate + excluded + pending`. Attributes a viewing only through a trusted Letterboxd claim. | Call an I4 writer, mint a Film, derive a fact from a viewing, or guess an unattributed viewing. |
| Import package and runner | `src/personal-diary-import.js`, `scripts/personal-diary-package.mjs` | Turns one verified plan into ordered, bounded, **create-only** chunks with digests; verifies a package by regenerating it from the pinned plan; classifies a chunk by reading its target rows; runs chunks through an import run bound to the approved package; plans the delta between two frozen plans. | Run on its own, replace or merge a viewing, write a marker, import Stage A facts, or flip Stage B. |

Nothing in the Worker, `build.mjs` or any other operator imports these modules (asserted by `tests/personal-diary-import.mjs`).

## 2. L0: reproducible freeze (read-only; needs its own scoped read approval)

1. Operator prints the statements: `node scripts/personal-diary-freeze.mjs --print-reads`. Every statement is a `SELECT`. Paged reads are keyset-ordered; the cursor is in bound parameters.
2. A **separately approved** read-only run executes `collectFreezeRaw(db, {pageSize})` over an approved read-only transport and saves its output as one `raw.json` (`pins:{before, after}`, `documents`, `claims`). Order: the **provenance pins and inventory** (ratings authority `ratings_domain_authority`, the Stage A and Stage B `personal_stage` rows, document parts/keys/bytes of the three Stage B keys, and the `letterboxd`/`tmdb` claim inventory); then **pass one**: the keyset pages of those document parts and of the claims, followed by an order-independent canonical digest of each row set; then **pass two**: the same reads and digests; then the pins and inventory again.
3. Assemble: `node scripts/personal-diary-freeze.mjs raw.json --id <manifest id> --at <ISO instant> > bundle.json`.
4. Plan and package offline: `node scripts/personal-diary-package.mjs bundle.json --at <ISO instant> > package.json`.

**Guarantee, stated narrowly:** the freeze is a repeatable, scoped observation with refusal on detected drift. It is **not** an atomic snapshot. The assembler refuses: `freeze_unstable` when the pins are absent, the ratings authority is not `d1/open`, Stage A is not open at its flip generation, Stage B has any recorded flip (open, held, or `flip_generation` set), or any pin, inventory or row-set digest differs between the passes; `freeze_incomplete` when the rows in hand are not exactly the first-pass rows or do not equal the inventory; `freeze_inconsistent` for non-contiguous parts, mixed etags, an unparsable document, a malformed row, a read result of the wrong shape or non-monotonic cursor keys. An absent optional document (`diaryHistory`, `diaryState`, `removalQueue`) is recorded under `freeze.absent` and planned as no rows.

## 3. The package

`packageDigest` is the SHA-256 over canonical JSON of `{version, planDigest, manifestId, manifestDigest, at, chunkStatements, chunks:[{no, kind, digest}]}`. `at` is the import timestamp written to `updated_at` of rows that carry one. Viewing, cursor and queue provenance times are taken from the documents and preserved.

Rows, in this order (history first, cursor last; ADR 0246 decisions 6.1/8):

1. `personal_viewing` — attributed Diary entries, keyed by `(film_id, viewing_key)`. Repeats, same-day collapsed counts, stable keys, ratings at entry, aliases and change evidence are preserved as stored.
2. `personal_removal_lookup` with its `personal_removal_ref` rows in the same unit. An unresolved lookup is imported with `film_id` null. The queue never mints a Film.
3. `personal_removal_control` — the migration seed row is updated in place only while it is still the unused seed (`rev=1`, `dropped_refs=0`, pause and legacy-link null, `updated_at` epoch). Dropped-reference count, pause and the legacy-link scan cursor are preserved.
4. `personal_diary_cursor` — written last, once, from the frozen `state.json`.

**Facts.** Stage A already owns Personal facts. This package writes no `personal_fact` row. The live Diary page order remains history → facts → cursor; the G2 baseline keeps that order by importing history first and the cursor last, and by leaving facts to the Stage A import.

**Pending viewings.** An unattributed or conflicting viewing is `pending` and is not stored (`personal_viewing.film_id` is required). A later freeze that attributes the same entry is `pending.promoted` in the delta and is not a blocker.

**Create-only.** Viewing, lookup, ref and cursor statements are plain `INSERT`s. There is no `ON CONFLICT` overwrite. The control statement is a compare-and-swap `UPDATE` of the seed, not a second insert. Every batch opens with one guard that passes only while the `personal_guard` singleton **exists**, Stage A is open at its flip generation, Personal stage B has no recorded flip (marker row absent, or `closed` with `flip_generation` null) and the legacy ratings authority is `d1`/`open`. Stage C documents stay documents.

Accounted but **not imported here:** pending viewings, malformed entries (`excluded`), and Personal facts (`stage_a`).

## 4. Chunk states and the receipt

There is **no extra receipt table**: the target I4 rows are the receipt. `classifyChunk` reads every row a chunk would create and returns `absent`, `applied`, `partial` or `conflict`. The control row always exists; the unused seed classifies as `absent` for that item, and a matching imported image classifies as `applied`. `createImportRun(pkg, plan, {packageDigest})` is the only way to execute. Every run first classifies the entire package: the only admissible shape is applied chunks followed by absent chunks. A Film id named by a planned viewing or attributed lookup must exist (`film_missing`). A post-write readback that cannot be trusted is `chunk_outcome_unknown` (never retried here).

`verifyImported` requires every chunk `applied` and no extra rows in `personal_viewing`, `personal_removal_lookup`, `personal_removal_ref` or `personal_diary_cursor`. The control singleton must still be the one row.

## 5. L3 import GO envelope (to be named exactly by the owner; none exists yet)

| Item | Required content |
| --- | --- |
| Inputs | The pinned freeze receipts, the `bundle.json` manifest digest, `plan.json` digest, `package.json` `packageDigest`, `at`, chunk size and chunk count, each with its SHA-256 as reviewed. |
| Preconditions (verified live, read-only, immediately before) | Schema version at or above 73 and the 0073 objects present (AIR-900); Stage A open at its flip generation (AIR-903); `personal_stage` has **no row for B**, or a `closed` never-flipped row; no Personal marker of any stage changes; the legacy ratings authority is `d1/open`; every Film id in the package exists; viewing/lookup/ref/cursor tables are empty or classify as `applied` chunk by chunk; `personal_removal_control` is still the seed or already matches the package. |
| Stop | `chunk_partial`, `chunk_conflict`, `out_of_order`, `chunk_outcome_unknown`, `film_missing`, Stage A not open, a flipped or open Stage B, ratings authority not `d1/open`. Never retry a partial or conflicting chunk. |
| Not this GO | Stage B flip (G3 / AIR-907), I4 OPEN writers, live Diary writes, Stage C import or flip, retries/reset of in-flight work. |

## 6. Delta to G3 (verified, nothing applied)

`planDiaryDelta(basePlan, nextPlan)` classifies keyed rows (viewing `film_id|viewing_key`, lookup lid, ref, control, cursor) and the pending/excluded freeze keys. `safeForCatchUp` is false when any already-imported row **or** a pending/excluded key disappeared, except a pending viewing that is attributed in the later plan (`pending.promoted`). Concurrent adds and in-place changes are reported, not applied. G3 consumes this; this card does not flip.

Offline proof: `tests/personal-diary-import.mjs`. Evidence: [AIR-906 offline](../evidence/d1-migration/air-906-personal-diary-import-offline-2026-12-21.md).
