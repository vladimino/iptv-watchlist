# AIR-1002: canonical-producer and catalog-enrichment schemas served from the run-level template (slice 1)

22 Dec 2026 (UTC). Evidence for [AIR-1002](https://trello.com/c/8tY4w6zs), slice 1 of finding F1 of the [AIR-991 CI census](air-991-ci-census-2026-12-22.md). Built on `origin/main` `514e8ed5`. **Test-only change:** no production code, gate, classification, weight, runner, workflow, shard or assertion changed. Local numbers are measurements on a shared, contended machine; CI numbers are not yet available for this change (section 6).

## 1. What changed

Many test files replayed the whole numbered migration chain themselves (`readdirSync('migrations')` and the sqlite3 CLI) at module load or per world. The run-level template of AIR-987 (`tests/schema-template.mjs`: `migratedCopy`, `migratedCopyOf`) already replays each distinct migration set once per run into a read-only published file and hands every caller a private copy. Slice 1 converts the two families the census ranks:

- **34 replay statements in 30 files** now call `migratedCopy` / `migratedCopyOf` (17 `canonical-producer-*`, including the support library `canonical-producer-budget-lib`, and 13 `catalog-enrichment-*`; `catalog-enrichment-workflow-orchestration-failure` had three, `catalog-enrichment-workflow` two, `canonical-producer-events`, `-combined-tick`, `-fast-path`, `-ledger` and `-telemetry` two each).
- `tests/canonical-producer-budget-lib.mjs` replayed the chain once **per importing process**; it has **14 importers** (`canonical-producer-attempt-deadline`, `-attempt-prevention`, `-budget-boundaries`, `-budget`, `-chain`, `-ensure-successor`, `-epoch-budget`, `-first-cause`, `-handoff-scenarios`, `-lease-boundary`, `-plan-discontinuity`, `-stage3-matrix`, `-stop-readback`, `-telemetry`). One statement removed, 14 per-run replays avoided.
- Module-load replays per full run of these files: **47 before** (33 statements in 29 files plus the library's 14 importer processes), **0 after**. The shared template is built once per distinct set per run root: 12 distinct sets are used (the independent review counted two more than the executor: <=12 in `canonical-producers.mjs` and <=36 in `canonical-producer-events`; the figure "at most 10" in the PR body is superseded by 12). CI has one run root per shard, so up to three builds per set per CI run, and publication is atomic but not single-flight, so concurrent processes can each build a missing set; the saving below is therefore an upper bound that does not subtract build cost (head, <=19, <=37, <=38, <=66, <=67, <=70, <=75, <=76, <=87), so at most 10 builds per run root instead of 47 replays.
- Copy-per-world isolation is unchanged: every world still `copyFileSync`s a private file; a converted template file is itself a private `migratedCopy` that the test then mutates (opening the authority, seeding), never the shared read-only template.
- Prefix sets keep their exact semantics: `<=19` (`canonical-producer-schema*`), `<=37`/`<=38` (`canonical-producer-events`), `<0067` (`-combined-tick`, `-fast-path`, `-ledger`, `-telemetry`), `<=67` (`catalog-enrichment-workflow*`), `<=87` (`-workflow-orchestration-failure`), `<=0071` minus the universal file (`-universal`), `<0076` and `<0077` (`-repair-index-0077`) are passed as explicit name lists to `migratedCopyOf` or as `upTo` to `migratedCopy`.

## 2. Schema equality (what is proven)

`tests/schema-template-contract.mjs` already proved a template copy equals a fresh replay (schema and seeded rows) for `upTo` 1, the middle of the chain, 73 and the head, and the pristine/private/read-only/atomic-publication properties. This slice **adds** (no assertion removed) equality of the copy and a fresh replay for the sets these files use that were not covered: `upTo` 19 and 67 through `migratedCopy`, the explicit lists up to 38 and 87 through `migratedCopyOf`, and the explicit lists that stop before `0067_` and `0077_`; and that an `upTo` and its explicit name list share one template (same key). The key is the digest of the exact SQL text of the selected files, so a converted file cannot meet a template of different content.

## 3. Files left unchanged, and why

| File or helper | Reason |
| --- | --- |
| `tests/on-hold-chain.mjs` (`holdMigrated`; used by `catalog-enrichment-universal.mjs` for `holdMigrated(59)`, and by `canonical-producer-chain`, `-driver`, `-driver-mutation-lib`) | A different chain: the active files up to 0057 plus the on-hold files in their original numbers. It is not a prefix of `migrations/`, so the template cannot produce it. Candidate for a follow-up (a template keyed by that explicit file list would work with `templateOf`). |
| `catalog-enrichment-episode-lib.mjs`, `catalog-enrichment-universal-apply-candidate.mjs` and every other file using `migrated(...)` from `tests/prediction-d1-flow-lib.mjs` | Already on the AIR-987 template; nothing to convert. |
| `canonical-producer-schema.mjs` (the migration under test) | Only the **fixture prefix** `<=19` is served from the template. The migration under test (0020 and its mutants) is still read from `migrations/` and applied to a copy, the chain-order assertion still reads `readdirSync('migrations')`, and the README/CI greps are untouched. |
| `catalog-enrichment-repair-index-0077.mjs` | Same: the predecessor fixtures (`<0077_`, `<0076_`) come from the template; migration 0077 itself (hash, text, idempotence, refusal on a wrong version) is applied from its file as before. |
| Every `canonical-producer-*` and `catalog-enrichment-*` file not listed above | They contain no chain replay (verified by `grep` for `readdirSync('migrations')` and `readFileSync('migrations/...')` over both families; the three remaining hits are file-name listings, not replays). |

No file whose purpose is the migration chain itself (replay, apply order, checksum) belongs to these two families, so none had to be left for that reason.

## 4. Local measurement

Same machine (4 vCPU, shared with other agents: load average 4.5 to 10 during the runs, other executors ran `canonical-producer-*` tests at the same time; therefore **timings are noisy**), same commands, interleaved before/after: `node scripts/run-tests.mjs --dir <directory of symlinks to the 30 files> --suite core --jobs 1` run from a worktree of `origin/main` ("before") and of the branch ("after"). The runner sets `IPTV_TEST_RUN_ROOT`, so the template is shared across the files as in CI; `--jobs 1` removes self-contention between the measured files. Per-file seconds are the runner's `ok <file> (<s>)` lines. 3 runs of the before side (278.3, 202.9, 283.9 s summed), 4 runs of the after side (164.6, 169.1, 197.4, 247.5 s). One further before run was killed by an external SIGTERM and discarded.

| Set (summed file time) | before min / median | after min / median | change (min) |
| --- | ---: | ---: | ---: |
| 30 converted files | 202.9 / 278.3 s | 164.6 / 183.2 s | -38.3 s (-19%) |
| of which `canonical-producer-*` (17) | 102.6 / 150.2 s | 83.3 / 93.2 s | -19.3 s |
| of which `catalog-enrichment-*` (13) | 100.3 / 125.9 s | 80.3 / 90.6 s | -20.0 s |
| 14 importers of `canonical-producer-budget-lib` (3 runs each side) | 213.7 / 225.0 s | 194.7 / 201.8 s | -19.0 s (-9%) |

`min` is the least contended run and is the better estimate of the saving; the medians include contention that differs between the two sides (the first before run overlapped with load above 10). `canonical-producer-telemetry` is in both sets (one file, counted in both rows). Per replay, the saving is about 1.3 to 2.5 s per file (for example `catalog-enrichment-signal-scan` 1.5 s to 0.2 s, `canonical-producer-budget-lib` importers about 1.5 s each); files that spend most of their time elsewhere (`catalog-enrichment-drain`, `-producer`, `canonical-producer-telemetry`) gain 1 to 4 s of 20 to 40.

Per converted file (seconds, `--jobs 1`, runner root):

| File | before min | after min | before median | after median |
| --- | ---: | ---: | ---: | ---: |
| canonical-producer-adapters-mutation.mjs | 7.9 | 9.4 | 14.0 | 9.8 |
| canonical-producer-adapters.mjs | 2.7 | 1.6 | 3.5 | 1.6 |
| canonical-producer-admission-handoff.mjs | 2.6 | 1.5 | 3.8 | 1.7 |
| canonical-producer-budget-lib.mjs | 1.3 | 0.2 | 1.9 | 0.2 |
| canonical-producer-combined-tick.mjs | 3.9 | 2.8 | 5.4 | 3.2 |
| canonical-producer-events.mjs | 2.2 | 2.1 | 3.2 | 2.5 |
| canonical-producer-fast-path.mjs | 3.5 | 1.5 | 4.7 | 1.8 |
| canonical-producer-identity-isolation.mjs | 2.4 | 1.0 | 2.8 | 1.1 |
| canonical-producer-ledger.mjs | 5.6 | 3.8 | 7.5 | 4.2 |
| canonical-producer-movie-ref.mjs | 4.5 | 2.9 | 5.6 | 3.5 |
| canonical-producer-owed-integration.mjs | 7.1 | 5.8 | 9.6 | 7.0 |
| canonical-producer-schema-mutation.mjs | 20.1 | 18.3 | 35.1 | 21.9 |
| canonical-producer-schema.mjs | 2.7 | 2.6 | 3.5 | 3.0 |
| canonical-producer-store-mutation.mjs | 10.2 | 8.3 | 14.9 | 9.4 |
| canonical-producer-store.mjs | 2.6 | 1.3 | 2.9 | 1.4 |
| canonical-producer-telemetry.mjs | 20.2 | 17.1 | 25.1 | 20.0 |
| canonical-producers.mjs | 3.1 | 1.6 | 3.5 | 1.8 |
| catalog-enrichment-catchup-marked-preference.mjs | 2.0 | 0.5 | 2.5 | 0.6 |
| catalog-enrichment-credits-namespace.mjs | 3.9 | 2.1 | 4.6 | 2.5 |
| catalog-enrichment-d7-sla.mjs | 2.3 | 1.0 | 2.7 | 1.1 |
| catalog-enrichment-drain.mjs | 19.9 | 17.6 | 25.7 | 21.6 |
| catalog-enrichment-due-head.mjs | 3.1 | 1.5 | 3.8 | 1.6 |
| catalog-enrichment-producer.mjs | 30.3 | 27.1 | 39.8 | 28.4 |
| catalog-enrichment-repair-index-0077.mjs | 1.8 | 1.8 | 2.2 | 1.8 |
| catalog-enrichment-signal-scan.mjs | 1.5 | 0.2 | 1.9 | 0.2 |
| catalog-enrichment-units.mjs | 3.8 | 2.2 | 4.8 | 2.3 |
| catalog-enrichment-universal.mjs | 8.2 | 7.6 | 9.6 | 9.1 |
| catalog-enrichment-wake.mjs | 1.9 | 0.5 | 2.0 | 0.7 |
| catalog-enrichment-workflow-orchestration-failure.mjs | 11.6 | 9.5 | 14.4 | 11.2 |
| catalog-enrichment-workflow.mjs | 10.0 | 7.8 | 10.6 | 9.2 |

Per importer of the budget library (3 runs each side):

| File | before min | after min | before median | after median |
| --- | ---: | ---: | ---: | ---: |
| canonical-producer-attempt-deadline.mjs | 13.8 | 12.2 | 14.2 | 14.0 |
| canonical-producer-attempt-prevention.mjs | 2.5 | 0.9 | 2.6 | 1.0 |
| canonical-producer-budget-boundaries.mjs | 20.2 | 19.1 | 20.8 | 20.0 |
| canonical-producer-budget.mjs | 18.9 | 17.3 | 19.3 | 18.3 |
| canonical-producer-chain.mjs | 4.6 | 4.3 | 4.7 | 4.7 |
| canonical-producer-ensure-successor.mjs | 30.9 | 26.8 | 31.2 | 29.0 |
| canonical-producer-epoch-budget.mjs | 24.9 | 22.1 | 28.0 | 24.9 |
| canonical-producer-first-cause.mjs | 9.2 | 6.8 | 9.3 | 7.4 |
| canonical-producer-handoff-scenarios.mjs | 10.7 | 9.9 | 12.4 | 10.7 |
| canonical-producer-lease-boundary.mjs | 22.2 | 20.7 | 22.4 | 21.2 |
| canonical-producer-plan-discontinuity.mjs | 3.8 | 2.0 | 3.9 | 2.0 |
| canonical-producer-stage3-matrix.mjs | 19.6 | 18.3 | 20.9 | 19.5 |
| canonical-producer-stop-readback.mjs | 5.8 | 5.7 | 6.8 | 5.8 |
| canonical-producer-telemetry.mjs | 23.6 | 24.2 | 24.8 | 24.9 |

## 5. Estimated effect in CI (an estimate, not a measurement)

- Local file-time saving: about 38 s for the 30 files and about 19 s for the 14 importers (one file in both), roughly 55 s of summed file time of about 420 s, i.e. 13%.
- CI to local ratio of these files is about 1.1 to 2x (AIR-991 section 5), so 60 to 110 s of summed CI file time across the three shards.
- At about 18 concurrent files (3 shards x about 6), the critical-path effect is about **3 to 6 s of the roughly 358 s mean max shard (1 to 2%)**. It is smaller than the census upper bound for all 273 files (30 to 45 s) because this slice holds 30 of them and each replays once, not 2 to 3 s each. The remaining 260 or so files with a local replay are the rest of F1 (slice 2).
- The CI "before" per-file means for the converted files that the census lists are `catalog-enrichment-producer` 44.9 s, `-drain` 32.1 s, `-workflow-orchestration-failure` 20.5 s, `-workflow` 16.0 s, `-universal` 12.3 s and `canonical-producer-telemetry` 28.3 s (AIR-991 sections 4 and 5); the other converted files are below the census cut-off.

## 6. CI evidence

`node scripts/ci-telemetry.mjs --logs 20` reports per-file times of the runs that exist; this change has none until its PR runs complete. The comparison of the PR's `ok <file> (<s>)` lines with the AIR-991 means above is recorded in a comment on the PR once the exact-head CI is green. Until then only the local numbers of section 4 exist, and local gain is not CI gain.

## 7. Verification

- Clean tree: a detached worktree of the committed head (no uncommitted file, `node_modules` shared by symlink) ran all 30 converted files **standalone** (private template, `node tests/<file>`; all 30 exit 0, 285 s summed) and **under the runner** (`node scripts/run-tests.mjs --dir <symlinks> --suite core --jobs 3`: 30 of 30 passed; and the 14 importers: 14 of 14 passed). No hidden reader of a repo path was introduced: the only new import is `./schema-template.mjs` in `tests/`.
- Focused: `node tests/schema-template-contract.mjs`, `node tests/test-classification.mjs`, `node tests/documentation-governance.mjs`, `node tests/run-tests-runner.mjs` pass.
- Standalone runs (no verified run root) use the module's private 0700 directory, so every file still works when run alone, and a file that cannot verify any directory falls back to a real replay (`migratedCopy` contract).

## 8. Limits

- Local timings under contention; the 14-importer set has 3 runs per side with an after-minus-before spread comparable to the saving for several single files (for example `canonical-producer-telemetry`, `-chain`).
- The estimate in section 5 rests on one CI/local ratio range and a slot count; it was not measured in CI.
- `holdMigrated` (on-hold chain) replays remain in `catalog-enrichment-universal` and the three `canonical-producer` files above; they are outside the numbered-chain template by construction.
