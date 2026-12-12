# AIR-928 per-tick retirement: offline prototype (2026-12-12)

Status: offline preparation only. No production DELETE, DDL, import pass, flag, Task or lease change was made.

## Scope (owner decision of 12 Dec 2026, simplified variant B)

Physically clean R2 and the already-imported D1 archive cohort of Catalog Enrichment per-tick events. No read filter, tombstone, new table or manifest state, and no universal Events delete. The importer reuses the strict classifier and fails closed on per-tick objects before admission.

## What exists

- `src/events-per-tick-cohort.js`: strict classifier (per_tick, episode_report, other_type, ambiguous, unreadable).
- `src/event-history-import.js`: per-tick and ambiguous `catalog_enrichment` objects are refused as unmappable (no schema change, no excluded state).
- `src/events-per-tick-retirement.js`: pure builder of ONE atomic maintenance batch under authority r2/gen 0: fence, exact premises (schema version, object count, guard texts, retained totals/sequence, cohort tuple, admission-generation binding, no other catalog_enrichment rows, no refs/sources/publications/exceptions/dispositions), guard drop, delete with per-statement change counts, byte-equivalent guard restore with a text check, postconditions; `captureState()` reads the aggregate premises plus a COMPLETE private image outside the batch: every column of every row of eleven tables (Event records, refs, sources, legacy keys, import pass/manifest/exception/disposition, publication, authority, schema contract) in primary-key order and bounded pages, every schema object definition and every sequence row (both metadata reads in bounded ordered pages, each checked against an independent count, a full row shape, the separately read object count and the `event_record` counter); a count that moves while paging, a truncated page or a row with a missing column makes the image incomplete (`imageProblems()`), and `retirementBatch()` refuses an incomplete before-image. In the batch itself each of those tables is asserted to have exactly its before-image row count (one statement can assert counts, not a field-level image). `reconcile()` compares the after-image with the before-image minus exactly the cohort's rows (`applied`) or with the whole before-image, cohort included (`unchanged`); anything else, including an incomplete image on either side, is `uncertain`: no retry, no repair. This is a field-level before/after proof of the scoped read; it is not claimed to be a byte-identical production proof, and if an exact read were not feasible in the real transport the attribution would stay `uncertain`.
- `tests/events-per-tick-historical-fixtures.mjs`: frozen historical per-tick bodies produced by the pre-retirement writer (revision `1a9a710^`, before the AIR-927 retirement commit); the runtime writer is not reintroduced. The classifier is a pinned operator file (`src/events-per-tick-cohort.js` is in `PINNED_FILES`), so a GO binds the classification to concrete bytes.
- `MAX_COHORT=100` is the bound of this operation (one JSON value per statement, 100 KB per statement, about 700 bytes per entry), not a product limit; a larger proven cohort is refused and split or re-derived, never truncated.
- `tests/events-per-tick-retirement.mjs`: runs the batch against the real migrations in a scratch SQLite stand-in.

## Result

The batch commits or rolls back as a unit in the stand-in, including mid-batch SQL errors, late failure and drift of every premise. Retained rows, `sqlite_master` and the sequence counter are byte-identical after apply.

## Offline acceptance versus the operation envelope

This report and its PR cover offline acceptance only: protection (the importer fails closed), the inert maintenance prototype and the read-only inventory. The operation envelope (fresh exact manifest, the unindexed R2 cohort, then the linked D1 batch) is a separate step with its own review and exact owner GO. No provider experiment, DELETE, DDL or import is part of this change.

## Not proven

Transactional DDL and transport atomicity of the production D1 are NOT proven by an offline stand-in. If the production mechanism cannot execute the drop/delete/restore in one transaction, return evidence and a minimal alternative; do not design a numbered migration in advance. Recovery relies on a D1 Time Travel bookmark and a private before-image kept outside the repository.

## Sequence (gated, not authorized here)

After AIR-927 cessation of publication: fresh exact manifest; the unindexed R2 cohort separately; then the linked D1 remainder. No import pass between the D1 batch and R2 deletion. Independent review and an exact owner GO precede any destructive apply.

Operator pin composite after this change: `6d2a4f81a985f85b46d38881f7ce915ed13890930b87a63750b2f4692cb4e98d`.
