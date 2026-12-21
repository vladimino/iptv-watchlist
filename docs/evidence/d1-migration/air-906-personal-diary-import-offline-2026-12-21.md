# AIR-906: Personal G2 Stage B freeze, create-only Diary import package and delta plan, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live export, no import, no schema apply, no marker, flag, Task, Access, R2 or legacy-document change. The deliverable is two dormant modules (`src/personal-diary-freeze.js`, `src/personal-diary-import.js`, offline CLIs `scripts/personal-diary-freeze.mjs` and `scripts/personal-diary-package.mjs`), their test `tests/personal-diary-import.mjs` and the [runbook](../../runbooks/personal-diary-import.md). An offline PASS is evidence for planning the L3 import, **not** a GO and **not** Done.

## Proven (scratch D1 over the real migration chain, `tests/personal-diary-import.mjs`)

`tests/personal-diary-import.mjs` builds the legacy Diary store as raw D1 `ratings_document` rows (`letterboxd/diary/history.json` with a viewing-id entry, a same-day collapsed entry with two viewings, an unattributed entry and a conflicting-claim entry; `letterboxd/diary/state.json`; `enrichment/removal-rating-lookups.json` with a claimed pending lookup, a rated legacy lookup and an unresolved pending lookup) plus Film claims, loads the same rows into a scratch D1 and runs the real `collectFreezeRaw` SQL and keyset pagination over it (two rows per page), assembles the freeze, plans it, builds the package and runs it on scratch SQLite databases created from the **real active migration chain plus the Personal I1+I4 schema** (`tests/personal-facts-support.mjs`, Stage A open and Stage B closed so the G2 guard can pass).

Covered:

- Freeze reads are `SELECT` only; two-pass pin/inventory/digest identity; refusals `freeze_unstable` (ratings generation moved, authority not `d1/open`, Stage A not open, Stage B open/flipped), `freeze_incomplete` (dropped part vs inventory), `freeze_inconsistent` (unparsable body). An absent optional cursor or queue is recorded under `freeze.absent`.
- Accounting `input = imported + duplicate + excluded + pending`. Repeats and stable keys are preserved. Unattributed and conflicting viewings stay pending and are not stored. An unresolved removal lookup is imported with `film_id` null. Dropped-reference count, pause and legacy-link cursor are preserved on the control row.
- Create-only chunks: viewing/lookup/ref/cursor statements are plain `INSERT`s; the seeded control row is a compare-and-swap `UPDATE`. Each batch opens with the Stage A open / Stage B never-flipped guard. The cursor chunk is last. Package regeneration matches. A swapped `ON CONFLICT` statement fails `verifyPackage`.
- Scratch apply, whole-package `verifyImported`, replay `already_applied`, Stage B flipped guard writes nothing, Stage A closed guard writes nothing, `chunk_partial`, lost-reply `applied_after_error`, `out_of_order` before any extra viewing write, `film_missing` when a planned `film_id` has no Film, resume after a prefix. A pre-existing Stage A fact row is unchanged.
- Delta: identical freeze is `safeForCatchUp`; a new viewing is an add; a vanished imported viewing blocks G3; a pending viewing that is attributed in the later freeze is `pending.promoted`.
- CLI `--print-reads` / assemble / package; Worker `build.mjs` and `src/worker.js` do not import the modules.

Not proven here: a live production freeze, the L3 import, Time Travel bookmarks, or Stage B flip. Those remain owner-gated and are not authorized by this evidence.
