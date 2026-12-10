# AIR-902: Personal G2 Stage A baseline import package, offline (ADR 0246)

Date: 11 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live export, no import, no schema apply, no marker, flag, Task, Access, R2 or legacy-document change. Base: `main` at `533c1c9`. The deliverable is three dormant modules (`src/personal-baseline-freeze.js`, `src/personal-baseline-import.js`, offline CLIs `scripts/personal-baseline-freeze.mjs` and `scripts/personal-baseline-package.mjs`), their test `tests/personal-baseline-import.mjs` and the [runbook](../../runbooks/personal-baseline-import.md). An offline PASS is evidence for planning the L3 import, **not** a GO and **not** Done.

## Method

`tests/personal-baseline-import.mjs` builds the legacy store as raw D1 rows (documents partitioned into parts of one etag, as the legacy store writes them), assembles the freeze, plans it with the unchanged I3 planner, builds the package and runs it on scratch SQLite databases created from the **real active migration chain plus the Personal schema** (the same world as `tests/personal-facts-support.mjs`). Observation ids come from the retained legacy `observation()`; no comparator or resolver is reimplemented.

## Scenario matrix

| Area | Proven (test section) |
| --- | --- |
| Freeze reads | every statement is a `SELECT`; cursors live in bound parameters (A) |
| Freeze assembly | multi-part documents reassemble; optional absent document recorded under `freeze.absent` and bundled `null`; shuffled raw rows give identical pins and manifest digest; the I3 planner consumes the bundle unchanged (A) |
| Freeze refusals | generation moved between first and last read, authority not `d1/open`, missing after-read, missing part, mixed etags, unparsable document, pointer naming no retained snapshot, empty manifest id (A) |
| Package | plan digest recomputed; floor parity non-zero refused; floor without fact refused; counts equal the plan; fact before floor in one chunk; create-only statements only, at most 100 bound parameters; deterministic and independent of input order; `at` and chunk size bound into the digest; tampered statement, reordered chunks and a smuggled `UPDATE` refused (B) |
| Apply on scratch D1 | all chunks `applied`; rows per table equal the plan; `floorParity` zero missing and zero older; `rolled_back` history kept; pending and conflict evidence stored open; a contradictory source record writes no fact; no `personal_stage` row written; legacy generation unchanged; typed reader still `unavailable` before and after (C) |
| Replay and resume | second run classifies every chunk `already_applied`; a run stopped half way resumes from the first absent chunk; a later admission outcome settling an open observation still reads `applied`; chunk size 6/8/40 yields byte-identical tables (C) |
| Stage guard | an open, held, or ever-flipped Stage A refuses before any write; a closed never-flipped marker admits the import (C) |
| Failures | a colliding row aborts the whole batch (nothing lands) and classifies `conflict`; one pre-existing row classifies `partial` and stops; missing Film refused before writing; lost reply classified by readback as `applied_after_error` with exactly the chunk's rows; failure before commit reports `chunk_failed` with state `absent`; tampered chunk refused before any read (C) |
| Delta | identical re-freeze is safe; a concurrent owner re-rate of one Film is `changed` (one fact, one added history row), deterministic digest; a fact moving backwards, a removed or altered history row and a changed lineage target block; an observation attributed by a later claim is `settled`, not removed; forged plans refused (D) |
| CLIs and dormancy | `--print-reads`, freeze, package CLIs exit 0/1/2 correctly and never modify their input; no `src/` module and not `build.mjs` mentions the new modules (E) |

Fixture accounting as measured by the test run: personal `input 13 = attributed 7 + duplicate 2 + pending 1 + conflict 2 + excluded 1`; floors `planned 4, missingFact 0, olderThanFloor 0`; history `planned 4`; package `21 rows in 4 chunks` (4 facts, 4 floors, 4 history, 3 open observations, 1 settled evidence, 5 lineage), at most 9 statements and 3 037 bytes per chunk, 8 732 bytes in total; not imported: 2 duplicates, 1 excluded, 2 pending lineage keys, Diary viewings (Stage B), Watchlist evidence ([AIR-901](https://trello.com/c/w6Tjwflo)).

## Synthetic scale (planner and builder only)

A generated 5 000-Film bundle (10 000 facts, 5 000 floors, 5 000 history rows, 5 000 lineage keys) planned in about 0.7 s and built in about 0.6 s: 25 000 rows in 647 chunks of at most 40 statements and 21 945 bytes, 9.0 MB of statements in total. This measures the **in-memory builder**, not D1: the scratch database is a local SQLite stand-in. No production count, D1 write cost or latency is measured or claimed; the 40-statement chunk size is a provisional tuning default, not a provider limit, and the L3 GO verifies current D1 limits and account telemetry.

## Design decisions recorded

- **No receipt table.** Stage C's `personal_import_*` tables are the archive chunk intent and receipt of another slice. Stage A rows are keyed and immutable enough that a readback of the target rows is a stronger receipt than a second state store, and it needs no migration (compute first).
- **Create-only with a stage guard** rather than reusing the marker-open fact writer: that writer requires an open Stage A and decides against live state, whereas G2 loads a frozen baseline into a closed stage and must not replace anything.
- **Attributed non-effective observations** (for example the older rating of a second record of one Film) are kept as `attributed` source-observation rows so no input is lost from the relational store; a floor occurrence that is the stored floor row is not duplicated.
- **Lineage `manifest_id`** is freeze provenance and is excluded from the delta comparison.

## Not proven here (stays with later gates)

The L3 import itself and its readback on production; the production database transport for the runner; measured D1 behaviour; the G3 catch-up writer, old-writer drain and flip; Stage B and C; the Watchlist evidence seed (AIR-901); independent review; exact-head CI and post-merge deploy.
