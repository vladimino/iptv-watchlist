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

A 256-link chain took about 4 s in the `sqlite3` shell (the shell start is about 3 ms). No such chain exists or is expected: the withdrawals of one proposition are owner actions, and the realistic size is a handful of rows. The point is the shape, not the size: a ledger with no cap must not have a cost that is a power of its size, because the veto also runs **inside the write batch**.

## Change: a fast walk for the ledger as the writers produce it, the earlier closure as the fallback

`seq` is AUTOINCREMENT, every writer omits it, and a Film-bound scoped `refutes` must name an existing row (`film_identity_evidence_scope_target`, migration 0042), so in the ledger the writers produce a withdrawal has a higher `seq` than its target. For that ledger the reduction now visits the rows of the proposition from the newest to the oldest, one step per row: a row is in force when no row naming it as its scope is already in force (one seek on `film_identity_evidence_scope_ref` and a substring test on the in-force keys). Semantics are unchanged: an even chain restores the target, an odd chain withdraws it, one live withdrawal among several is enough, a superseded row is never in the walk.

**The `seq` order is not guaranteed by the schema.** Migration 0041 accepts an explicit `seq` (it only refuses a duplicate) and the scope trigger checks existence and proposition, not order. A target inserted with `seq` 100 and a valid withdrawal inserted later with `seq` 50 is schema-valid; ADR 0184 says a withdrawal withdraws the named key whenever it is present. A first version of this change answered `identity_evidence_unresolved` for such an edge, which changed the accepted semantics; the review of PR #1213 caught it. The reduction now checks whether **any** edge of the proposition has a lower `seq` than its target. If none does, the fast walk answers. If one does, the closure walk of #1190 answers instead: it grows the in-force keys one settled row at a time, is correct for any causal order, and a row that never settles (a cycle) makes the reduction `identity_evidence_unresolved`. The JS reduction is that closure for every input, so the SQL fast path is a pure optimisation and `tests/claim-ledger-veto.mjs` compares the two on the real migrations, including rows whose `seq` was scrambled (half of the 60 random ledgers; at least 6 contain a withdrawal below its target), the deterministic counterexample (target `seq` 100, withdrawal `seq` 50, with an even chain on top, in three `seq` orders), a stored-cycle case (the target trigger dropped in a scratch database; a cycle cannot be stored for this Film-bound proposition) and a scoped `refutes` whose target is absent.

### Measured VM steps, fast walk

| Shape (rows) | 256 | 1 024 | 4 096 | Growth per 4× rows |
| --- | ---: | ---: | ---: | --- |
| many independent asserts (`wide`) | 46 560 | 184 800 | 737 760 | ×3.97, ×3.99: linear |
| one assert withdrawn by many rows (`fan`) | 52 237 | 206 605 | 824 077 | ×3.96, ×3.99: linear |
| a withdrawal chain (`chain`) | 54 018 | 213 763 | 852 739 | ×3.96, ×3.99: linear |

(The 8 to 256 row series of the first measurement agrees: 1 715 to 41 643 for `wide`, 2 077 to 45 229 for the 256-link chain, against 3 250 to 1 487 778 and 24 037 to 323 519 949 for the walk of #1190.)

### Wall time and the byte work behind the steps

VM steps are not the whole cost. Each step appends to a growing key string (65 bytes per in-force row) and tests it with `instr`, and the ranking is materialised, so the **bytes moved grow faster than the steps**: about quadratically in the in-force rows, at about 65 bytes per row per step. Representative wall time in the `sqlite3` shell, minus its start (best of three, local, one core), whole reduction:

| Shape | 256 rows | 1 024 rows | 4 096 rows |
| --- | ---: | ---: | ---: |
| `wide` | 18 ms | 91 ms | 1 591 ms |
| `fan` | 20 ms | 94 ms | 1 454 ms |
| `chain` | 19 ms | 88 ms | 1 187 ms |

So the FAST walk is linear in VM steps (only on a topological `seq`; the closure fallback for a non-topological `seq` stays superlinear, cubic on a chain) and superlinear in time: ×4.6 to ×5 per 4× rows up to 1 024 rows, and ×13 to ×17 from 1 024 to 4 096 rows, where the key string is about 266 KB. The answer is **not a cap**: no row or depth ceiling is applied, and none is proposed here. It is a measurement: a handful of rows (the realistic size of one lid and TMDB movie) costs microseconds to a few milliseconds, a few hundred rows tens of milliseconds, and the superlinear byte work only matters above about a thousand rows of one proposition, which no writer produces. These are local SQLite timings, not D1 durations; the production size of a proposition is still unmeasured (see "Not done"). If a production read ever shows a proposition in the thousands, the next step is a change to the walk (for example one `instr` per withdrawal edge against a smaller set), not a ceiling.

### Measured cost of the closure fallback

Only a ledger with a withdrawal below its target in `seq` reaches it (no writer produces one). A chain whose `seq` runs against its causal order, VM steps and time: 16 links 120 394 (15 ms), 32 links 817 002 (30 ms), 64 links 6 038 442 (95 ms), 128 links 46 474 282 (769 ms): cubic, as before. It is reached only for such a ledger, is correct for any order, and is bounded by the size of one proposition.

## Query plan (SQLite 3.45, real indexes)

- The rows of the proposition are read through `film_identity_evidence_object (object_kind, object_value)`, that is, every row whose **object** is that TMDB movie, then filtered by subject. This is a correction of the wording of #1190, which said the subject index: the plan does not use `film_identity_evidence_subject`. The rows read per evaluation are the `same_work` rows of all lids for that movie plus its `candidate_for` rows, a handful for a real movie. The reduction evaluates the filtered set about nine times (once per `live` test); that constant is included in the step counts above. The plan shown is the fast path; the closure fallback adds its own scans of the proposition.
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

`tests/claim-ledger-veto.mjs` runs 60 seeded random ledgers of one proposition (up to 12 rows: restricts, page-check and owner asserts, reconstructed and rootless rows, proposition-level and scoped refutes, supersessions; half with an explicit, scrambled `seq`) and asserts that the SQL reason, the JS reduction, the guard boolean and `readClaimLedgerVeto` agree on every one that the schema accepts, that at least 48 of them are accepted, that at least 6 have a withdrawal below its target in `seq` and that at least three different verdicts are reached. The cost test asserts that four times the rows costs less than 4.6 times the VM steps for each shape and that 256 rows stay below 200 000 steps (a regression guard, not a product ceiling); run against the walk of #1190 it fails on the first shape (101 922 to 1 487 778 steps).

## Reuse contract with AIR-807 S2 and S3 (integrated 5 December 2026)

One mechanism, one owner: `src/claim-ledger-veto.js`. S2 ([#1264](https://github.com/vladimino/iptv-watchlist/pull/1264), merged as `c357cc1`) extracted the ledger-owned `REDUCTION` prefix and added `claimLedgerEligibleProofSql`, `claimLedgerEligibleProofGuard` and `readClaimLedgerEligibleProof`, which read the same `live` set as the veto. On the combined tree both the veto (`claimLedgerReasonSql`, `claimLedgerGuard`, `readClaimLedgerVeto`) and the eligible proof use the ONE `REDUCTION`, which here is the AIR-624 walk: the fast newest-to-oldest walk when `seq` orders every withdrawal after its target, the closure fallback otherwise. There is no second evaluator and no copy of the walk; S2's post-insert proof and revocation assertion is unchanged and now rides the optimised walk.

Checked on the combined tree: `tests/claim-ledger-veto.mjs` (the eligible proof under a withdrawal below its target in `seq`, seq100 -> seq50: not eligible; a withdrawal of the withdrawal in any `seq` order: eligible again; and the VM-step bound of the shared fast path for the eligible proof on the 64- and 256-link chain, below 4.6x for four times the rows and below 200 000 steps) and `tests/film-admission-unified.mjs` (S2's own fixtures, including withdrawal-of-withdrawal restoration). The interface `{lid, tmdb}` in, verdict or boolean out, is unchanged. S3 owns the typed evidence family and its reader and must call this module rather than reimplement the reduction. Historical Ratings repair (S9/S10) keeps the read-before-reserve rule recorded above. This module does not activate the legacy planner or the bundle; the planner still does not import the veto, and activation of the historical planner stays a separate gate from delivery of the shared guard.

## Reproduce

```bash
node tests/claim-ledger-veto.mjs
```

## Not done and why

- **A2 authority, drain and family (a) import readback.** The read-only IPTV MCP tools available to the executor do not expose the identity-evidence writer control, the A2 interval or the family (a) import state. `feature_flags` (read 2 December 2026, 07:11 UTC) shows no flag involved: it reads no storage. The generic Cloudflare D1 query tool takes arbitrary SQL and is not a verified read-only route, so it was not used. **Blocker:** a named read-only source (an MCP tool or an owner-run read) for those states; until then the activation preflight below cannot be completed.
- **Production cardinality of the proposition** (rows per lid and TMDB movie) and D1 `rows_read`/duration were not measured; they need the same source.
- No activation diff was applied. The plan is in [the claim backfill runbook](../../runbooks/letterboxd-claim-backfill.md#ledger-veto-activation-plan-air-624-not-executed).
