# AIR-907: Personal G3 Stage B recovered-base cutover, offline (ADR 0246)

Date: 21 Dec 2026 (UTC). Scope: **L0 offline only**. No production read or write, no live freeze, capture, catch-up, marker flip, flag, Task, Access, R2 or legacy-document change. The deliverable is the dormant recovered-base input to the existing Stage B cutover (`src/personal-diary-recovery.js`, `src/personal-diary-recovery-capture.js`, `src/personal-diary-recovery-delta.js`, `plan-recovered` on `scripts/personal-diary-cutover.mjs`, retained-bytes acceptance on the dormant operator), its tests and the [runbook](../../runbooks/personal-diary-import.md#6a-recovering-the-baseline-commitment-when-the-private-package-is-lost-offline-only). An offline PASS is evidence for planning a later L0 capture and L3 catch-up/flip, **not** a GO and **not** Done. The lost AIR-906 `plan.json` / `package.json` bytes were not present and were not invented. A later freeze of the live Diary documents is the NEXT plan, not a substitute baseline.

## Proven (scratch D1 over the real migration chain)

`tests/personal-diary-recovered-cutover.mjs` builds the G2 Diary store as planned I4 rows, applies the create-only import on scratch SQLite from the **real active migration chain plus the Personal I1+I4 schema**, captures the imported rows with two SELECT-only passes, proves the accepted package commitment, and plans a recovered-base cutover onto a later freeze.

Covered:

- `recoverDiaryCommitment` reproduces the package digest of the imported rows under a test envelope marked with `RECOVERED_TEST`. The hasher takes freeze overlapping document-array order of refs (`refOrder`); primary-key order with ≥2 refs per lookup is `recovery_commitment_mismatch`. The compiled production envelope `ACCEPTED_AIR_906` (packageDigest `ea73fdf3d85ce157e172fada894a11b18406764798f932323e5e861a28d09532`, 82/16/20/1/1 rows, 6 chunks, 120 rows, `at` `2026-12-20T23:49:22.000Z`) is refused for a scratch capture.
- Pending and excluded keys are recorded unrecovered (`pendingRecovered: false`, `excludedRecovered: false`). A later-attributed viewing appears as `viewings.added`, not a guessed `pending.promoted` key. The original G2-plan path still reports `pending.promoted` when the base plan is present.
- `planDiaryCutover` recovered variant is `version: 2`, `base.kind: 'recovered'`, `basePlanDigest: null`, and carries the accepted `packageDigest`. Mixing a base plan or package is `base_variant_mixed`. A recovered plan with `SYNTHETIC` is `recovered_synthetic_refused`. The CLI has no `--synthetic`, `--package` or `--apply` on `plan-recovered`.
- Catch-up inserts the added viewing, the later-attributed viewing and the added lookup; replay writes nothing; parity holds; flip opens Stage B.
- JSON cannot carry the retained bytes (`recovered_input_required`). `acceptCutover` requires `--retained` and `--capture-sha256` on the recovered path and refuses mixing those with an original-plan artifact. The private-file reader refuses a group/other-readable file.
- Worker `build.mjs` and `src/worker.js` do not import the recovery or cutover modules. Recovery files are in the pinned G3 operator closure.

Not proven here: a live production capture of I4 rows, a live freeze, catch-up, Time Travel bookmarks, Worker I4 routing, or Stage B flip. Those remain owner-gated holdpoints. This delivery does not add a production `--recovery-capture` command (that would be its own L0 GO and must not change the already-used G2 import operator pin).
