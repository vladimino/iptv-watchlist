# AIR-928 per-tick retirement: offline prototype (2026-12-12)

Status: offline preparation only. No production DELETE, DDL, import pass, flag, Task or lease change was made.

## Scope (owner decision of 12 Dec 2026, simplified variant B)

Physically clean R2 and the already-imported D1 archive cohort of Catalog Enrichment per-tick events. No read filter, tombstone, new table or manifest state, and no universal Events delete. The importer reuses the strict classifier and fails closed on per-tick objects before admission.

## What exists

- `src/events-per-tick-cohort.js`: strict classifier (per_tick, episode_report, other_type, ambiguous, unreadable).
- `src/event-history-import.js`: per-tick and ambiguous `catalog_enrichment` objects are refused as unmappable (no schema change, no excluded state).
- `src/events-per-tick-retirement.js`: pure builder of ONE atomic maintenance batch under authority r2/gen 0: fence, exact premises (schema version, object count, guard texts, retained totals/sequence, cohort tuple, admission-generation binding, no other catalog_enrichment rows, no refs/sources/publications/exceptions/dispositions), guard drop, delete with per-statement change counts, byte-equivalent guard restore with a text check, postconditions; `reconcile()` classifies a lost response as applied, unchanged or fault.
- `tests/events-per-tick-retirement.mjs`: runs the batch against the real migrations in a scratch SQLite stand-in.

## Result

The batch commits or rolls back as a unit in the stand-in, including mid-batch SQL errors, late failure and drift of every premise. Retained rows, `sqlite_master` and the sequence counter are byte-identical after apply.

## Not proven

Transactional DDL and transport atomicity of the production D1 are NOT proven by an offline stand-in. If the production mechanism cannot execute the drop/delete/restore in one transaction, return evidence and a minimal alternative; do not design a numbered migration in advance. Recovery relies on a D1 Time Travel bookmark and a private before-image kept outside the repository.

## Sequence (gated, not authorized here)

After AIR-927 cessation of publication: fresh exact manifest; the unindexed R2 cohort separately; then the linked D1 remainder. No import pass between the D1 batch and R2 deletion. Independent review and an exact owner GO precede any destructive apply.

Operator pin composite after this change: `d78f7a5aa7da731e878ae5dbf27908bae9ef755c13f75f971ddfecf395976ea4`.
