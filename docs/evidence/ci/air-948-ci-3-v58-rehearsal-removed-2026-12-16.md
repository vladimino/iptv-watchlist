# AIR-948 CI-3: historical v58 to v67 migration rehearsal removed (owner decision)

16 Dec 2026. Offline. Built on `37a4481`. Test-only: one test file deleted, registry and weights synced. No SQL migration, operator, runtime, schema, production, workflow or shard-count change. Historical evidence, runbooks and receipts are not rewritten.

## Decision

The owner decided (Trello AIR-948, comment of 16 Dec 17:50 UTC) that the full historical rehearsal of migrations 0059 to 0067 is deleted, not moved to nightly. AIR-873 is Done and later migration windows already verify the generic manifest and operator pins, schema refusal, atomicity and lost response.

## Deleted

`tests/d1-migration-window-v58.mjs` (381 lines; 105 s of CI file time, about 42 s direct, 174 sqlite3 spawns). Its scenarios, all one-shot and historical:

- the full v58 to v67 apply on a populated predecessor (paths A to E) and the known-drift alternate path under owner decision A, with the populated-predecessor fixture (`populate`, `world`, `buildChain`);
- refusals, rollback and lost response of that specific window, and unknown drift at 58, 66 and 67;
- argument parsing and status for `--window v58`;
- the pin of the v58 manifest (0059 to 0067 hashes) and of the committed `scripts/d1-migration-window-v58-reference.json`.

No compact copy of the historical apply was created.

## Active dependencies checked (retained, not touched)

| Dependency | Where it is still verified |
| --- | --- |
| `V58_ALTERNATE` (`canonical_producer_chain` derived hash) used by the active G1 window | `tests/personal-g1-window.mjs` (reference alternates, refusal of any other drift) and the G1 reference checks; passes |
| `V58_MANIFEST` stays unchanged and never takes 0068, `v58ManifestSha256()` differs from later manifests | `tests/d1-migration-window-v67.mjs`, `v68.mjs` (kept asserts); pass |
| the table fingerprint carried through later windows | every later window test pins its own migration hash and that its committed reference equals the regenerated one |
| semantics of migrations 0059 to 0067 on a fresh install | the per-migration files `migration-0059` to `migration-0067` and `migration-0068` tests, unchanged |
| operator code (`V58_*`, `loadV58Reference`, `chainReportV58`) and the committed v58 reference JSON | kept in the repository; only the historical rehearsal test is gone |

## Analogous finished windows

Direct times (all pass): v56 7.6 s, v67 14.9 s, v68 16.4 s, v69 15.2 s, v70 17.1 s, v71 16.6 s, v73 11.4 s, v74 16.1 s, v75 11.4 s, v76 9.0 s, v77 10.6 s, v78 10.2 s, v79 11.2 s, v80 11.0 s, v81 11.6 s, v82 11.6 s. Each is a short single-migration window whose chain and reference pins still protect a later window or the active operator. None is proven obsolete here, so none is deleted (no blanket removal).

## Registry

`node tests/test-classification.mjs`: 1036 files, core 937 (was 1037 / 938), non-functional 39, split 34, 46 gated checks. The v58 entry and its weight (86) are removed. Three-shard core plan: every core file appears exactly once and the v58 file is absent. `tests/run-tests-runner.mjs`, `d1-migration-window-v67`, `v68` and `personal-g1-window` pass.

Expected effect: about 105 s less core file time (about 2 % of a run); a load reduction, not a promised wall-time gain.
