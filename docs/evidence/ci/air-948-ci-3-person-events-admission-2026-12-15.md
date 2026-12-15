# AIR-948 CI-3: Person O3 retained; limited D1 stand-in calls move to the persistent SQLite helper

15 Dec 2026. Offline. No production read or write. Built on `608014c4`. Direct file times on one machine, run one after another, not a CI critical path. No runtime, schema, authority, flag or Task change. No provider cap removed and no assertion changed or weakened.

Open pull requests on that main (#1606, #1568, #1228, #1226, #1225, #1219) do not touch these files.

## What was measured

| File | Direct run before | Where the time went (CPU profile) |
| --- | --- | --- |
| `events-d1-http-env.mjs` | 36 s | 29 s in `spawnSync` of the sqlite3 shell |
| `film-admission-tmdb-first.mjs` | 33 s | 29 s in `spawnSync`, about 30 private copies with 90 to 160 statements each |
| `canonical-person-o3-production.mjs` | 16 s | 8 s in-session sqlite, 4 s `spawnSync`; one reconciled world and a retained PASS artifact already exist |

Setup is not the cost. In `events-d1-http-env.mjs`, `world()` costs 0.776 s for the first call and about 0.031 s for each later one: 0.776 + 31 x 0.031 is about 1.74 s with the first call, about 0.96 s for the warm calls, out of 36 s.

## The experiment (Controller review of #1625, P1.1)

`d1Standin` prefixes every statement with `.limit expr_depth 100` and `.limit compound_select 5` when a test asks for D1's own limits. `needsOneShot` rejects every dot command, so each such call started its own sqlite3 process and bypassed the AIR-408 helper. The process start is not a contract; the limits are.

The change, in the existing helper and no second cache:

- `sqliteSync(args, {input, limits})` takes an explicit tuple, `{expr_depth, compound_select}`, validated: only those two names, whole non-negative numbers, otherwise an error. It is not a dot command in the script: a script with its own dot command is still one-shot, and so is every other case `needsOneShot` rejected.
- The tuple names its own session: a limited connection is never reused by an unlimited call or by another tuple. Its `.limit` lines are sent before every call, so each call applies exactly the limits a fresh process was given and prints the same lines; `d1Standin` strips them as before.
- A limited call is always answered in JSON mode (the printed limit lines would be read as a quote-mode header). A call with a tuple does not use the migration template copy.
- `d1Standin` passes the tuple and no longer puts dot commands in the script, for single statements and for the write batch with SELECTs. A write batch is still one `BEGIN`/`COMMIT` script.

## Checks

`tests/sqlite-session-semantics.mjs` section 3c compares the persistent answer with a fresh process given the dot commands (status, stdout, stderr; text and JSON; depth, compound and both tuples; statements below and above the limit); checks the real refusal at depth 150 and six compound terms; checks no leak (limited then unlimited, unlimited then limited, another tuple on one file); checks a limited call after a failed one is limited again; foreign keys and the `last_insert_rowid()` counter as without a tuple; a failing batch leaves no row; and refuses a bad tuple. The semantics file, both target files, all 14 other users of `exprDepth` or `compoundSelect` and the classifier pass.

## Before and after, direct file time

| File | Before | After |
| --- | --- | --- |
| `events-d1-http-env.mjs` | 36 s | 10 s |
| `film-admission-tmdb-first.mjs` | 33 s | 3 to 4 s |
| `film-admission-unified.mjs` | 82 s | 10 s |
| `historical-inferred-claim-scope.mjs` | 182 s | 28 s |
| `historical-inferred-claim-recovery.mjs` | 136 s | 7 s |
| `historical-inferred-claim-runner-bounds.mjs` | 67 s | 5 s |
| `historical-inferred-claim-runner.mjs` | 34 s | 6 s |
| `watchlist-discovery-settle.mjs` | 18 s | 2 s |
| `event-d1-statement-limits.mjs` | 15 s | 3 s |

The others (`claim-ledger-veto`, `film-aggregate-resolver-pair-veto`, `historical-inferred-claim-support`, `personal-claim-planner`, `discovery-admission-bundle`, `watchlist-discovery-coverage`) did not move by more than 1 s. The gain is attributed to the process start that the limited calls paid; the remaining time is real SQL. These are summed direct file times, not a measured CI critical path; CI-4 measures that.

## Decision

All scenarios stay in core. `canonical-person-o3-production.mjs` is retained: no repeated setup, no limited calls. The other two stay core and are faster. Nothing moved to nightly.

Not in this slice: the remaining CI-3 files by ranking and CI-4 (per-shard timing, weight rebalance, the #1622 marker cleanup).
