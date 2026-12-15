# AIR-948 CI-3: canonical person v1 setup

15 Dec 2026. Offline. No production read or write. Built on `67a81de4`.

The five files each built the same migration chain through `migrated()` and then seeded the same nine-person world. A direct run still does that through `migrated()` and the existing process-local schema cache. Inside a verified runner root (`IPTV_TEST_RUN_ROOT` is a real `iptv-run-*` directory and the same path as `TMPDIR`) they copy one pristine file. The published file is never opened for SQL. A hit checks the size in the name and the SQLite header. Core CI has three roots, so the file is not shared across shards, and these five files are not guaranteed to land in one shard. Two cold processes may both replay; the link leaves one file. `prediction-d1-flow-lib.mjs` is unchanged, so other domains do not take this cache.

Nothing moves to nightly. Each file's world is the original nine-person cohort. Parity, reconcile, proof, diagnostics and retention are different contracts (stops, completeness, film proof, movement, diagnostics, PASS-only retention). Duration alone is not a reason to move them.

Open Person pull requests at the start of this slice (#1219, #1606, #1228) do not edit these tests. This slice does not change `src/`.

`assertChainContract` (15 Dec 2026, UTC): one private copy can gain a table while the other stays empty; a failed build leaves no file; a mismatched root gets no template directory; the first process in a fresh root reports `builds=1` and the second `hits=1`; two overlapping processes leave one published file.

Direct runs, cold process each time, exit 0. The before column is `migrated()` on `67a81de4`. The after column is this slice without a runner root (diagnostics includes the contract):

| File | Before | After, direct |
| --- | --- | --- |
| diagnostics | 17:38:33–17:38:46 (13 s) | 17:42:19–17:42:35 (16 s) |
| parity | 17:38:46–17:39:26 (40 s) | 17:42:42–17:43:21 (39 s) |
| proof | 17:39:26–17:39:53 (27 s) | 17:43:21–17:43:48 (27 s) |
| reconcile | 17:39:53–17:40:16 (23 s) | 17:43:48–17:44:11 (23 s) |
| retention | 17:40:16–17:41:01 (45 s) | 17:44:11–17:44:57 (46 s) |

The same five, one after another, in one fresh runner root, left one template and took 17 s, 37 s, 26 s, 22 s and 45 s (17:44:57–17:47:24). The saved work is the repeated chain replay, not the O2 seed, the verify or the retention checks. That is why the file walls barely move.

Not in this slice: the remaining CI-3 rehearsals and CI-4.
