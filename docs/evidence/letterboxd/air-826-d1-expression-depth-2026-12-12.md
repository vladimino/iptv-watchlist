# AIR-826: unified admission commit refused by D1's expression-depth limit (2026-12-12)

Status: offline reproduction and fix. No production write, sync, retry, reset, flag, schema or data change was made. Production facts below are read-only observations.

## Symptom

Every post-deploy Letterboxd Sync slot logs `film_admission_commit_failed` / `film_admission_stage_failed` (stage `commit`, code `film_person_unavailable`, causeClass `sql_error`). Two synthetic-equivalent pairs never apply; their admission receipts stay `unknown`, with about 107 abandoned retries each and no applied admission receipt since the unified path started on 9 December.

## Root cause

The unified admission commit is one fenced batch (about 47 statements). One statement asserts the claim-ledger veto by embedding the whole ledger reduction (`WITH RECURSIVE base/ord/walk/edge/grow/settled/live` plus the reason `CASE`) inside the fence wrapper `INSERT INTO film_person_cas ... (SELECT CASE WHEN EXISTS (...) AND (<veto>) ...)`. The extra nesting pushes the expression tree over D1's maximum depth of 100:

```
D1_ERROR: Expression tree is too large (maximum depth 100): SQLITE_ERROR
```

The sqlite3 CLI behind the test stand-in allows depth 1000, so the suite was green. The veto select alone and every other statement compile on D1.

Last known good: applied admission receipts of 28-30 November, before the unified path. First known bad: the first unified receipts on 9 December.

## Reproduction

Two levels, kept distinct:

1. Statement level (diagnosis). On a disposable local workerd D1 (Miniflare) with the production schema, the captured commit batch was run statement by statement: only the veto assertion fails, for both pairs, with the error above. This pinpoints the defect; it does not prove the corrected batch.
2. Full-batch provider proof. `node scripts/air-826-admission-workerd.mjs [--history N]` builds a disposable Miniflare D1 from the current migration chain (authority markers pinned to `d1`, receipt baseline sealed) and runs the real `admitUnified` -> `commitUnifiedAdmission` -> `fenced.commit` -> `DB.batch` (about 47 statements: producer fence, index unit, triggers, both receipt tails) for synthetic equivalents of the two retained pairs. Synthetic data only; aggregate counts only.
   - Legacy shape (the pre-fix veto wrapped in the assertion, rewritten at the `DB.batch` boundary): every attempt fails with `D1_ERROR: Expression tree is too large (maximum depth 100): SQLITE_ERROR` -> `film_person_unavailable`; after 105 attempts per pair, 210 non-applied receipts (two keys each), no Film row, no evidence, no applied receipt.
   - Shipped statement, same database after that history: both pairs `admitted`; per pair 1 Film row, 1 asserting evidence row and 2 applied receipts (both keys); the 210 older receipts are untouched.
   - A refuting ledger row landing after the plan: typed refusal `ledger_refuted`, batch rolled back (no Film, evidence or applied receipt).
   - A moved authority fence before the commit: the batch fails by the authority trigger and rolls back whole.

## Fix

`claimLedgerGuardStatement(lid, tmdb)` in `src/claim-ledger-veto.js` returns the assertion as one statement with the reduction hoisted. The verdict is identical: a missing fence row or a non-null reason sets `ok` to 0, the `CHECK` fails and the whole batch rolls back. `unifiedStatements` uses it; the batch is not split.

## Regression tests

- `tests/d1-standin.mjs` gains the test-only option `exprDepth`, setting the CLI's `expr_depth` limit.
- `tests/film-admission-unified.mjs` runs on `exprDepth: 100`. It fails before the change and passes after.
- `tests/claim-ledger-veto.mjs` proves, at depth 100, that the statement passes a clean ledger, fails the batch by the CHECK on `ok` for a refuting ledger and for a missing fence row, and that the old wrapped shape is refused.

## Limits

`src/personal-claim-planner.js` embeds the same guards inside a longer guard chain. It was not shown to fail and is unchanged. A passing local stand-in is not proof of the real D1; acceptance is the next natural Sync slot after deploy.
