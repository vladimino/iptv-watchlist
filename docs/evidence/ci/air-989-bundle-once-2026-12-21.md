# AIR-989: build the Worker bundle once per run (audit card C3)

Date: 21 Dec 2026 (UTC). Offline, local only (4 vCPU container, Node 22). Source: [AIR-986 audit](air-986-test-engineering-audit-2026-12-21.md) card C3. Standard: [testing guidance](../../process/testing-guidance.md). No production, flag, Task, D1 or R2 operation.

## 1. What changed

- New support module `tests/worker-bundle.mjs`: `workerBundle()` returns the built Worker (`server/index.js`, `server/workflow-entry.js`) of the checked-out tree. It is built once per run by running `build.mjs` in a scratch directory of links (never the repository `dist` that other tests rebuild), published atomically (directory rename), files 0444, and reused read-only.
- Location and verification reuse the AIR-987 mechanism instead of a copy: `tests/schema-template.mjs` gains `runCacheDir(family)` (verified shared run root = real `iptv-run-*` directory equal to TMPDIR, owned by this user, not group/other-writable; else a private 0700 directory removed on exit). If neither can be verified, `workerBundle()` does a real build into a throwaway directory. The existing schema-template behaviour is unchanged.
- The cache key is a digest of every build input (`build.mjs`, `package.json`, `src`, `public`, `data`, `scripts`); a published directory that fails verification (writable, incomplete, damaged) is replaced, never reused.
- `loadBundle` (`tests/get-write-audit-lib.mjs`, used by the GET/HEAD audits and route tests) and `tests/prediction-p17e-bundle-lib.mjs` use it; the seeded-ratings variant is written into the test's own directory, not next to the shared bundle.
- The inline `spawnSync/execFileSync(build.mjs)` of 38 test files was replaced by `workerBundle()` and the path of `dist/server/*` by the returned path. No assertion was removed or weakened; each file still asserts on the same bundle text or imported Worker.
- New core file `tests/worker-bundle-contract.mjs` (registered in `scripts/test-classification.mjs`).

Kept on their own build on purpose: `build-atomic-dist.mjs` (tests the build itself); `user-read-memory.mjs`, `footer-memory.mjs` and `prediction-p17e-profile.mjs` (their non-functional sections run `scripts/footer-memory-profile.mjs`, which reads the repository `dist`); files that only read `build.mjs` as text or read an existing `dist` without building.

## 2. Contract test

`tests/worker-bundle-contract.mjs` asserts: the shared bundle equals a fresh build byte for byte (both artefacts, same file set); files read-only and unchanged after a consumer imported the Worker; not the repository `dist`; concurrent processes publish one directory and a later process builds nothing; an unrelated TMPDIR, a group/other-writable root and no root are refused (private, still a real equal build); private bundles are per process; the digest changes with any changed byte or added file; a tampered (writable) published bundle is rebuilt.

## 3. Measurement (honest)

Method: the 50 files that build or load the bundle (the 38 converted, plus the get-write-audit and p17e consumers via the two libraries), run serially one process per file with `IPTV_TEST_SUITE=core` and one shared run root, on `origin/main` and on this branch, same container. All 50 passed in both.

| | Wall (s) | CPU user+sys (s) |
| --- | --- | --- |
| `origin/main` | 384 | 230 |
| this branch | 308 | 219 |

The machine was shared (load average 10 to 15 on 4 vCPU) while measuring, so wall time is not reliable; the CPU delta is the usable number: about 12 CPU-seconds, **about 1.2% of the 979 s mean per-run sum of the three core shards** reported by `node scripts/ci-telemetry.mjs --window 10` on 21 Dec 2026 (mean per-run max shard 377 s). The audit estimate was 1 to 3%; the measurement is at its low end (one `build.mjs` costs about 0.3 to 0.9 s here, less than the audit's 0.95 s, and some files still pay for it once per run). CI per-shard numbers after the merge are the real check; none exist yet for this change. Single local measurement; the transfer to CI is an **Estimate**.

## 4. Limits

Not verified: a full `npm test` here (focused runs of every touched file and the contract only); CI shard numbers after merge. A stale bundle across one run is impossible for a tree that does not change during the run; a test that edits sources mid-run would need its own build (none does).
