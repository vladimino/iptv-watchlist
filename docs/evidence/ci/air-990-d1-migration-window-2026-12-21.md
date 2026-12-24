# AIR-990: D1 migration-window test family, re-measured, scaffolding inventory and reference-generator fix

21 Dec 2026 (UTC). Offline evidence for [AIR-990](https://trello.com/c/GSceMc7H) (card C4 of the [AIR-986 audit](air-986-test-engineering-audit-2026-12-21.md)). Built on `origin/main` `a514ac2a` (AIR-987 schema template and AIR-988 merged). No production, flag, Task, D1 or R2 operation. No test file, assertion, pin or refusal was changed or removed.

## 1. Re-measurement on current main

The family is now **22** files (`tests/d1-migration-window-v*.mjs`; the audit counted 23). Each was run alone, sequentially, under one shared verified run root (`IPTV_TEST_RUN_ROOT`, as `scripts/run-tests.mjs` sets it) so the AIR-987 schema template is reused after its first build.

- Result: the summed time is **dominated by neither the populate/stop/run/status scaffolding nor `migrated()`**. `migrated(N)` is a file copy after AIR-987 (about 5 ms warm, about 1 s to build a template once per `upTo`). The cost is `serialize(buildVNNReference())`, which every file calls to prove that the committed reference JSON equals a fresh generation: `scripts/d1-migration-window-reference.mjs` replayed the whole chain 0001..N+1 as one `sqlite3` process **per migration file** (about 70 to 90 processes, each with its own fsync), although versions below the window base are never snapshotted.
- Direct builder cost on an otherwise idle machine, before and after (one call): `buildV58Reference` 4.98 s to 2.66 s, `buildV76Reference` 4.97 s to 2.11 s, `buildV90Reference` 5.80 s to 2.48 s. The same builder runs once per file, so about 3 s of each file's wall time is saved.
- Per-file wall time, sequential run, before and after the change (below). The "before" column was taken while parts of the analysis were running on the same machine and is therefore inflated by contention (the idle builder numbers above are the clean figure); the "after" column was taken with the machine otherwise idle. Summed: **320.6 s before (contended) and 161.7 s after**. The clean saving is estimated from the idle builder numbers at **about 3 s x 22 = 65 s** per full pass; the audit's 536 s CI figure came from parallel shards, so the relative effect there is **Estimate** 10 to 12 percent of the family, about 1 percent of the summed core file time.

| window | file lines | `assert.` lines | `await stop(` refusals | before (s) | after (s) |
| --- | ---: | ---: | ---: | ---: | ---: |
| v56 | 388 | 152 | 23 | 9.82 | 5.79 |
| v67 | 195 | 98 | 9 | 22.75 | 11.32 |
| v68 | 228 | 125 | 9 | 23.87 | 11.03 |
| v69 | 211 | 107 | 7 | 18.22 | 10.28 |
| v70 | 229 | 121 | 9 | 22.18 | 10.73 |
| v71 | 210 | 108 | 9 | 16.16 | 11.26 |
| v73 | 125 | 78 | 6 | 12.64 | 7.79 |
| v74 | 275 | 166 | 12 | 20.93 | 11.03 |
| v75 | 178 | 67 | 5 | 10.97 | 5.76 |
| v76 | 102 | 32 | 2 | 9.65 | 4.33 |
| v77 | 227 | 54 | 6 | 11.52 | 6.00 |
| v78 | 132 | 44 | 5 | 12.59 | 4.58 |
| v79 | 197 | 69 | 5 | 13.61 | 6.08 |
| v80 | 236 | 87 | 4 | 14.69 | 5.88 |
| v81 | 289 | 99 | 8 | 16.00 | 6.78 |
| v82 | 249 | 82 | 8 | 13.77 | 7.07 |
| v83 | 180 | 63 | 8 | 14.22 | 6.36 |
| v86 | 157 | 55 | 9 | 14.38 | 7.34 |
| v87 | 153 | 55 | 7 | 12.20 | 5.68 |
| v88 | 130 | 43 | 7 | 9.57 | 5.66 |
| v89 | 105 | 34 | 6 | 9.68 | 5.54 |
| v90 | 132 | 44 | 6 | 11.17 | 5.44 |

## 2. Unique contract versus repeated scaffolding, per file

Every file has the same shape: (a) a pin block (manifest file name and SHA-256, `serialize(buildVNNReference())` equals the committed reference, `parseArgs` echo of the pinned hashes), (b) `status` before and after the window, (c) a successful apply on a seeded or populated predecessor, (d) a concurrent-write apply, (e) refusal blocks through `stop(...)` (statement failure, uncertain write, window-specific preconditions), (f) the window's own invariants (rows kept, objects present).

| Part | Unique to the window? | Evidence |
| --- | --- | --- |
| Manifest file name, SHA-256 pins, reference-file equality | **unique** (pins differ per window) | block (a) in every file |
| Refusal set and expected `reason` values | **unique** (counts per file in the table; reasons differ by migration) | the `await stop(` lines |
| Seed or populate SQL and the post-apply invariants | **unique** (table-specific) | blocks (c) to (f) |
| `at`, `stop`, `strict`, `run`, `status`, `params`, `version` helper definitions | repeated verbatim modulo the window literal (identical in 14 of 22 files after normalising numbers; the other 8 inline the same shape) | `grep` of the helper lines |
| `import` header, `NOW` constant | repeated | 22 and 21 files |
| Replay of the migration chain inside the reference generator | **repeated 22 times (one per file) and the actual cost** | section 1 |

Helper definitions cost microseconds per file; sharing them would remove roughly 12 lines per file and no measurable time, while moving `params`/`run`/`status` (each carries the window literal, manifest accessor and operator contract) into a parameterized module would place the very pins and refusal expectations behind a factory, which is the risk the card names. **Decision: no change to the test files.** Every assert, pin and refusal stays literally in its own file.

## 3. The one change: reference generator replays the pre-base prefix in one session

`scripts/d1-migration-window-reference.mjs` (a developer and test tool; no runtime or production path imports it except `tests/d1-migration-window-*.mjs` and its own CLI): in 23 builders and `alternateHashes`, the migrations **below the window base** are now replayed in a single `sqlite3` session (`PRAGMA synchronous=OFF; journal_mode=MEMORY` on the scratch file, no durability needed) by `replayBelow` / `replayTextsBelow`. Every version from the base on still runs in its own session and is snapshotted exactly as before, the statements are the same `migrationStatements` output, and the transient-object detection and fingerprints are untouched. The `v72` candidate builder (no test file in the family, different input shape) is unchanged.

Equivalence proof: each window test asserts `serialize(buildVNNReference())` equals the committed `scripts/d1-migration-window-vNN-reference.json`; all 22 pass after the change, so every generated reference is byte-identical to the committed one. `scripts/d1-migration-window-production.mjs` and the reference JSON files are unchanged.

## 4. One-time local mutant checks (not a new gate)

Run against `tests/d1-migration-window-v76.mjs`; each mutant was reverted afterwards and the unmodified test passes.

| Mutant | Result |
| --- | --- |
| one hex character of a fingerprint in `scripts/d1-migration-window-v76-reference.json` flipped (corrupted pin) | test fails |
| generator prefix skips migration 0040 | test fails |
| generator prefix also swallows the base version 0076 (never snapshotted) | test fails |
| generator prefix not replayed at all | test fails |

No test file was edited, so there is no consolidated refusal to corrupt; the 170 `await stop(` refusal assertions are untouched.

## 5. Limits

- Wall-time figures are from one machine; CI shard timings were not re-read. The "before" column is contended (section 1).
- Only `tests/d1-migration-window-v*.mjs` were run after the change; `tests/test-classification.mjs` and `tests/documentation-governance.mjs` were run for the delivery (see the PR).
- The mutant checks confirm the tests fail on a wrong generator or a wrong pin; they do not prove the helpers are semantically equal to one-process-per-file in general, only for the 22 windows' committed references (which is the contract the tests enforce).
- Removing any window test remains out of scope and needs an owner disposition as in AIR-948.
