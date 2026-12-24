# AIR-987: run-level schema template for `migrated()` and test-schema helpers (21 Dec 2026)

Card: https://trello.com/c/o6t1cDut (audit card C1 of [AIR-986](air-986-test-engineering-audit-2026-12-21.md), direction AIR-669). Test-only change; no runtime, production, Worker or D1 effect. Rollback: revert the PR.

## Design

`tests/schema-template.mjs` (support module) builds, per run and per distinct migration list (`upTo` or an explicit list), one pristine database by replaying the real migrations once, publishes it atomically (build to a unique `.building` file, `link` to `<sha256-prefix>-<size>.sqlite`, loser of a race reuses the winner), makes it read-only (0444) and never opens it for SQL again. Every caller gets `copyFile` (exclusive create) to a fresh name, so no `-wal`/`-shm`/`-journal` of another test can sit next to a copy. The key is a digest of the exact SQL text, so an edited migration never meets a stale template. An empty chain (`upTo` 0) is not templated.

Ownership: a shared cache (`<IPTV_TEST_RUN_ROOT>/schema-templates`) is used only when the root is a real `iptv-run-*` directory equal to `TMPDIR`, not a symlink, owned by this user and not group/other writable (`scripts/run-tests.mjs` sets that root). Otherwise the template lives in a private 0700 directory of the process (removed on exit); if that cannot be verified either, the call falls back to a real replay into the destination. Direct local runs work the same way; shards share nothing but their own run root.

Converted: `tests/prediction-d1-flow-lib.mjs` `migrated(upTo)` (255 files, 949 call sites) and the per-call self-appliers with the identical replay block (26 files: catalog-completed-d1, catalog-film, catalog-poster-weekly-d1, catalog-posters-d1, catalog-watched-d1, discovery-authority, -bulk-replay, -bundle-slot-scan, -busy-live-lease, -chunk-budget, -chunk-catalog-read-census, -chunk-failure-log, -events-d1, -fence-collision, -metered-preflight-failure, -paged-write, -prior-generation-e2e, -prior-generation-proof, -revalidation, -same-generation-e2e, -slot-assignment, -user-read-fence, epg-checkpoint-certificate, identity-evidence-commit-fence, identity-evidence-discovery-decision, programme-catalog-d1-route). Migration-chain tests (replay 0001..N, apply order, checksum, window tests that replay on purpose) were not touched. No assert was removed or weakened; nothing moved to nightly.

Contract test `tests/schema-template-contract.mjs` (core): template copy `.dump` (schema and seeded rows) equals a fresh replay for upTo 1, 46, 73 and head; template bytes unchanged after writes to a copy; copies do not leak into each other or later copies; read-only mode; no sidecars; a refused (group-writable, symlinked, mismatched or non-`iptv-run-*`) root is never written; a second request is a hit; two processes cold-publishing into one root leave exactly one template and no `.building`.

A defect found by the shard run and fixed before the PR: `migrated(0)` (an empty chain, used by `d1-migration-window-v67/v68`) produced a zero-byte "template" that failed the completeness check; empty chains now bypass the template (asserted in the contract test).

## Measurement (local, 4 vCPU sandbox; CI numbers pending)

The audit's per-call figure (1.53 to 7.8 s) did not reproduce here: a warm replay of all 91 migrations through `sqliteSync` costs about 95 ms (about 290 ms for the first call of a process), a template copy about 5 ms. At 949 call sites that bounds the direct saving to roughly 85 s of the 6258 s summed time (about 1.4 %), not the estimated 10 to 20 %.

Core shard 2/3 (`npm test -- --shard 2/3`, jobs 6, all files pass), alternating runs:

| Run | Before (origin/main 5517e3a2) wall / summed file time | After wall / summed file time |
| --- | --- | --- |
| 1 | 441.7 s / 2516.3 s | 449.6 s / 2507.4 s |
| 2 | 529.5 s / 2993.7 s (noisy run) | 444.5 s / 2503.7 s |

No change is distinguishable from run-to-run noise (spread of the "before" runs alone is 88 s). The estimate of 10 to 20 % is **not confirmed** on this machine; per-file micro runs (`event-authority`, `ratings-run`, `prediction-domain-production`) were also within noise. Most of the other ~250 "self-appliers" already replay once per file and copy (a per-file template); a run-level cache saves one replay of about 95 ms per file there, so they were not converted. On a slower, contended CI runner the replay is costlier, so the CI measurement below decides whether the change earns its keep.

## Follow-up for the Controller

Per-shard `Run tests` before/after on at least 3 CI runs is **not yet measured**: take it from the PR's CI runs against the last three main runs (`node scripts/ci-telemetry.mjs`, AIR-984, when merged) and append it here. If CI shows no gain either, the safe options are to keep the contract-tested module (low risk, small gain) or revert; the card's acceptance on a measured gain is open until then.
