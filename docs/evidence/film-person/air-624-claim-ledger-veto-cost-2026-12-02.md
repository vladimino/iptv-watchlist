# AIR-624 claim ledger veto: cost, plan and fenced guard (offline, 2 December 2026)

> **Dated offline evidence, not a production read.** Everything below was measured on a synthetic ledger in a local SQLite 3.45 database built from the real migrations (`migrations/0001`–`0042`, the `film_identity_evidence` table with its triggers and indexes). No production store, binding, flag, Task, import or migration was touched. VM steps are SQLite's deterministic work counter; they are **not** D1 `rows_read` or D1 duration, which this run did not measure. Maintained contract: [Film and Person reference](../../reference/domain/film-person.md#ledger-veto-not-wired) and [D1 schema](../../reference/data/d1-schema.md). Card: [AIR-624](https://trello.com/c/g3Ka7qFa). Decision: [ADR 0184](../../adr/0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) amendment, option B (Accepted).

## What was asked

The Technical PASS of PR #1190 left one readiness check before any activation: show the total cost of the withdrawal walk on a representative proposition, because "the number of steps" of a recursive query is not a linear resource bound when each step rescans a table and a growing string. The activation also has to be shown to hold in the **actual fenced claim batch**.

## Finding 1: the walk merged in #1190 was not linear

The reduction of `same_work(letterboxd_lid, tmdb_movie)` merged in #1190 grew the in-force keys one row at a time, and each step searched all rows of the proposition and all withdrawal edges. VM steps for one reduction, by number of rows of the proposition:

| Shape (rows) | 8 | 16 | 32 | 64 | 128 | 256 | Growth per doubling at 256 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| many independent asserts (`wide`), merged walk | 3 250 | 8 898 | 28 642 | 101 922 | 383 650 | 1 487 778 | ×3.9, quadratic |
| one assert withdrawn by many rows (`fan`), merged walk | 4 624 | 12 472 | 40 456 | 145 576 | 552 424 | 2 152 552 | ×3.9, quadratic |
| a withdrawal chain (`chain`), merged walk | 24 037 | 124 669 | 787 245 | 5 563 277 | 41 763 917 | 323 519 949 | ×7.8, **cubic** |

A 256-link chain took about 4 s in the `sqlite3` shell (about 10 ms of that is process start). No such chain exists or is expected: the withdrawals of one proposition are owner actions, and the realistic size is a handful of rows. The point is the shape, not the size: a ledger with no cap must not have a cost that is a power of its size, because the veto also runs **inside the write batch**.

## Change: one step per row, newest to oldest

For this proposition the schema guarantees a withdrawal follows its target: every `same_work` row is Film-bound, and a Film-bound scoped `refutes` must name an existing row (`film_identity_evidence_scope_target`, migration 0042; only an unbound owner row may name a target that arrives later, and the initial slice refuses unbound rows other than `candidate_for`). `seq` is the causal order. The walk now visits the rows from the newest to the oldest, one step per row: a row is in force when no row naming it as its scope is already in force. A step is one seek on `film_identity_evidence_scope_ref` and one substring test on the in-force keys. Semantics are unchanged: an even chain restores the target, an odd chain withdraws it, one live withdrawal among several is enough, a superseded row is never in the walk, and a cycle is unresolved. A withdrawal that does **not** follow its target (a cycle, or a forward edge a later migration might admit) is `identity_evidence_unresolved` in both the SQL and the JS reduction; no stored ledger of this proposition can produce one today.

| Shape (rows) | 8 | 16 | 32 | 64 | 128 | 256 | Growth per doubling at 256 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `wide`, new walk | 1 715 | 3 003 | 5 579 | 10 731 | 21 035 | 41 643 | ×1.98, linear |
| `fan`, new walk | 2 077 | 3 485 | 6 301 | 11 933 | 23 197 | 45 725 | ×1.97, linear |
| `chain`, new walk | 2 077 | 3 468 | 6 252 | 11 821 | 22 957 | 45 229 | ×1.97, linear |

The 256-link chain is now about 14 ms in the same shell, and its answer is unchanged (even chain: the owner assert is back and lifts `restricts`; 255 links: still restricted).

## Query plan (SQLite 3.45, real indexes)

- The rows of the proposition are read through `film_identity_evidence_object (object_kind, object_value)`, that is, every row whose **object** is that TMDB movie, then filtered by subject. This is a correction of the wording of #1190, which said the subject index: the plan does not use `film_identity_evidence_subject`. The rows read per evaluation are the `same_work` rows of all lids for that movie plus its `candidate_for` rows, a handful for a real movie. The reduction evaluates the filtered set about nine times (once per `live` test); that constant is included in the step counts above.
- Each superseded-row test is a covering seek on `film_identity_evidence_superseded_once`; each withdrawal lookup is a seek on `film_identity_evidence_scope_ref`; the newest-to-oldest pointer is an automatic covering index on the in-memory ranking. No full scan of `film_identity_evidence`.
- The string tests cost memory comparison over a key list of at most 65 bytes per row, so they do not change the step counts; at 256 rows the list is about 17 KB.

## Finding 2: the guard in the fenced batch (tests/claim-ledger-veto.mjs)

The claim planner does not call the veto, so the only way to prove the atomic guard is `applyLetterboxdClaim(..., extraGuards:[claimLedgerGuard(lid, tmdb)])`, which asserts the same boolean inside the real receipted batch (one guard of the allowed 12; the planner's own are 9). Observed on the real schema:

| Case | Result |
| --- | --- |
| no ledger rows | `written`, one trusted claim |
| `restricts` row already there | the fenced batch fails (`film_person_precondition`), the 21-statement batch rolls back whole, **no claim**, receipt `failed` |
| `restricts` row inserted after planning, before the claim batch | same: nothing written, no revision consumed, the Film keeps only its trusted TMDB claim |
| same event again while the veto holds | `deferred` (outcome `failed`), still nothing written, still one receipt |
| the veto is then lifted by an eligible owner assert | the **same** event stays `deferred` (a failed receipt is not retried); a **new** event writes exactly once; repeating it is `already` |
| ledger row after the claim committed | the claim stays (the ledger never deletes a claim) |

Consequence for the activation: the fence alone turns a vetoed pair into a failed receipt and a typed throw. The planner must therefore read the veto **before** it reserves a receipt, so a refusal is a verdict (`not_proved` / `conflict`) with no receipt, and the fenced guard only covers the window between that read and the batch. Wiring only the guard would burn one event id per vetoed pair.

## Parity

`tests/claim-ledger-veto.mjs` now also runs 60 seeded random ledgers of one proposition (up to 12 rows: restricts, page-check and owner asserts, reconstructed and rootless rows, proposition-level and scoped refutes, supersessions) and asserts that the SQL reason, the JS reduction, the guard boolean and `readClaimLedgerVeto` agree on every one that the schema accepts, that at least 48 of them are accepted and that at least three different verdicts are reached. The cost test asserts that four times the rows costs less than 4.6 times the steps for each shape and that 256 rows stay below 200 000 steps. Run against the walk merged in #1190 it fails on the first shape (101 922 to 1 487 778 steps), so it guards the change.

## Reproduce

```bash
node tests/claim-ledger-veto.mjs
```

## Not done and why

- **A2 authority, drain and family (a) import readback.** The read-only IPTV MCP tools available to the executor do not expose the identity-evidence writer control, the A2 interval or the family (a) import state. `feature_flags` (read 2 December 2026, 07:11 UTC) shows no flag involved: it reads no storage. The generic Cloudflare D1 query tool takes arbitrary SQL and is not a verified read-only route, so it was not used. **Blocker:** a named read-only source (an MCP tool or an owner-run read) for those states; until then the activation preflight below cannot be completed.
- **Production cardinality of the proposition** (rows per lid and TMDB movie) and D1 `rows_read`/duration were not measured; they need the same source.
- No activation diff was applied. The plan is in [the claim backfill runbook](../../runbooks/letterboxd-claim-backfill.md#ledger-veto-activation-plan-air-624-not-executed).
