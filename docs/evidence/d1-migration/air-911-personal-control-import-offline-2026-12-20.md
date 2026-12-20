# AIR-911: Personal G2 Stage C freeze, create-only control import package and delta plan, offline (ADR 0246)

Date: 20 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live export, no import, no schema apply, no marker, flag, Task, Access, R2 or legacy-document change. The deliverable is two dormant modules (`src/personal-control-freeze.js`, `src/personal-control-import.js`, offline CLIs `scripts/personal-control-freeze.mjs` and `scripts/personal-control-package.mjs`), their test `tests/personal-control-import.mjs` and the [runbook](../../runbooks/personal-control-import.md). An offline PASS is evidence for planning the L3 import, **not** a GO and **not** Done.

## Proven (scratch D1 over the real migration chain, `tests/personal-control-import.mjs`)

`tests/personal-control-import.mjs` builds the legacy control store as raw D1 `ratings_document` rows (Diary-identity with a live reservation and a backlog id, a rated-candidates archive with pending and admitting codes, a sealed intent/receipt pair reconstructed from `receipt.entries`, an unsealed intent, a `chunks/*.candidates.json`, `migration.json`, a documents-manifest whose keys are `{key}` objects, executor/orchestration singletons and a finished run whose document phase is still `diary`), loads the same rows into a scratch D1 and runs the real `collectFreezeRaw` SQL and keyset pagination over it (two rows per page), assembles the freeze, plans it, builds the package and runs it on scratch SQLite databases created from the **real active migration chain plus the Personal I1+I4+I5b schema** (`tests/personal-control-support.mjs`, `world({stageC:false})` so the G2 guard sees Stage C absent).

Covered:

- Freeze reads are `SELECT` only; two-pass pin/inventory/digest identity; refusals `freeze_unstable` (ratings generation moved, authority not `d1/open`, Stage C open/flipped), `freeze_incomplete` (dropped part or omitted document vs inventory), `freeze_inconsistent` (unparsable body).
- Accounting `input = imported + duplicate + excluded + pending`. Unsealed intents are pending. `migration.json` and `*.candidates.json` are excluded. Live reservations are imported, not cleared. A finished run with document `phase: diary` is stored as `phase: done` (schema CHECK).
- Create-only chunks: every statement is a plain `INSERT`, each batch opens with the Stage C never-flipped guard. Package regeneration matches. A swapped `ON CONFLICT` statement fails `verifyPackage`.
- Scratch apply, whole-package `verifyImported`, replay `already_applied`, Stage C flipped guard writes nothing, `chunk_partial`, lost-reply `applied_after_error`, `out_of_order` before any extra write, `film_missing` when a planned `film_id` has no Film, resume after a prefix.
- Delta: identical freeze is `safeForCatchUp`; a new diary lid is an add; a vanished imported lid blocks G3; a vanished unsealed intent blocks on `pending`; leftover freeze keys including `registry.json` are `unclassified_control_document`; intent vs receipt lid sets must be identical.
- After G2 apply, flipping Stage C open, G2-imported sealed rows round-trip I5b `openImportChunk` (`sealed` from receipt + `items_hash`), `readImportChunk` and `validateDocumentsManifest`. A different `items_hash` is still `chunk_conflict`.
- CLI `--print-reads` / assemble / package; Worker `build.mjs` and `src/worker.js` do not import the modules.

Not proven here: a live production freeze, the L3 import, Time Travel bookmarks, or Stage C flip. Those remain owner-gated and are not authorized by this evidence.
