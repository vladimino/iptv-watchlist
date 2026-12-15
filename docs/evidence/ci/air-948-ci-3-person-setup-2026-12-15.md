# AIR-948 CI-3: canonical person v1 setup, measured and rejected

15 Dec 2026. Offline. No production read or write. Built on `67a81de4`.

The five files each call `migrated()` once (parity twice) for the same nine-person world. `sqlite-session.mjs` already copies an exact pristine migration script inside one process (`approvedMigrationChain` / `schemaTemplates`). A second cross-process file, shared only inside one runner root, was tried and removed. It is not part of the tree.

There is no demonstrated critical-path saving. The numbers below are summed file times, not a measured CI critical path. Direct runs before the helper summed to 148 s. Direct runs with the helper summed to 151 s. One sequential run inside a single root summed to 147 s. Core CI has three roots and starts cold builders in parallel, so that single-root sum is not a saving. The trial added five child processes to the mandatory diagnostics file: one mismatched-root case, two sequential and two concurrent. Up to four of those children built a cold chain.

| File | `migrated()` on `67a81de4` | With the rejected helper, direct |
| --- | --- | --- |
| diagnostics | 17:38:33–17:38:46 (13 s) | 17:42:19–17:42:35 (16 s) |
| parity | 17:38:46–17:39:26 (40 s) | 17:42:42–17:43:21 (39 s) |
| proof | 17:39:26–17:39:53 (27 s) | 17:43:21–17:43:48 (27 s) |
| reconcile | 17:39:53–17:40:16 (23 s) | 17:43:48–17:44:11 (23 s) |
| retention | 17:40:16–17:41:01 (45 s) | 17:44:11–17:44:57 (46 s) |

All five stay in core. Each world is the original nine-person cohort, and the files prove different contracts: stops and completeness, the film proof and movement, diagnostics, and PASS-only retention. A long file is not by itself a nightly move. No `src/` change. Open Person pull requests were not edited.

Not in this slice: the remaining CI-3 rehearsals and CI-4.
