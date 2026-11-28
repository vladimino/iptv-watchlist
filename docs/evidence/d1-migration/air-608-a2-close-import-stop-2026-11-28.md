# AIR-608 (A2): production close and conditional import, STOP after the import (28 Nov 2026)

Dated record of the owner-authorized A2 plan stage on D1 `iptv` (UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`) and bucket `iptv`, run through the delivered operator `scripts/letterboxd-admission-cutover-production.mjs` on `main` `bf2698e026314a81456fd08e94e5447961b365ae`. Times are UTC (Europe/Madrid is UTC+1). It records what happened; the present state is read live. Native card: [AIR-608](https://trello.com/c/MSlOAAGR); prerequisites are the live native checklist of the card ([AIR-599](https://trello.com/c/vj7WPo27) to [AIR-607](https://trello.com/c/Daq02gYy), the last one operationally active with its full Done pending).

## Authorization and scope

Owner plan of [the card comment of 28 Nov 2026 12:23 UTC](https://trello.com/c/MSlOAAGR#comment-6b0ac7a7b599409268be4b54) and the owner's explicit chat GO «GO на close и условный import по плану» given after that comment. Scope: `--close` at generation 0 with the admission pin, then a **conditional** `--import` at generation 1 of the empty complete manifest, each under the stop conditions of the plan. **Not** in scope and **not** run: the flip, `--rollback-import`, `--reopen`, any retry, repair or delta, any source fetch, migration, Task, flag or Access change. Read credentials and the D1 token came from the session environment (names only, values never printed).

## Pins used (all equal to the plan)

| Pin | Value |
| --- | --- |
| Bytes digest | `206a9249ae28fc860c2216713bb4b09cd9c95860b634c466d5e0674cacb17516` (operator `dfea455862952637aa1c82045fed8a14d8af5d55cc0be0ec6150d625d51f3e52`) |
| Admission pin | `ac860b2798a29d69749c8c739107ec17284c085bc01346041346a9cf8a6d81db` (object ETag `4111f906a7c9602b11fae2b3cc7ee3a0`, 182,685 bytes, 735 rows, newest `updated_at` `2026-11-28T09:34:21.696Z`) |
| Manifest digest (empty cohort) | `260529a5d7e10d3eee388d43c3f9d3d9658acd83df2af38f4299db4c3c46d6a4` (inventory digest `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945`) |

## H-A before the close (12:26-12:28 UTC): proven

- Scoped `--status` (12:26:06): bytes, admission pin, ETag/size, manifest digest, 735 of 735 agree (R2-only, D1-only, mismatch, unknown identity, P4/P5/P7 all 0), 0 moved documents, no blocker, marker `r2` generation 0, C2 active (control generation 1 revision 2, rated scope done revision 1, cutoff `2026-11-28T04:00:00.000Z`), `H1_RULES` empty. Identical to the plan.
- Deployment: one version `77c0ab12-94d3-4eee-99ad-a3130300d4e9` at 100% since 12:22:25. A1 ([PR #1018](https://github.com/vladimino/iptv-watchlist/pull/1018)) merged on 26 Nov 2026 15:48:20 UTC; every version with events in the last 3 hours was deployed after it. A fresh deployment alone is not claimed as the drain.
- Workflows (all six): 0 running, queued, paused or waiting. Owner routes (`/api/admin/letterboxd-archive`, `/api/letterboxd/baseline`, `/api/admin/identity-work`, `/api/admin/letterboxd/lid-recheck`, `/api/letterboxd/ratings/executor`, `/api/letterboxd/sync/mode`): **0 requests in the last 24 hours** (the same telemetry did record 80 `/admin/` events in 24 hours, so route logging is live). Ratings run `finished` (`2026-11-28T09:35:35.047Z`), 0 open catalog-enrichment ticks, Letterboxd Sync mode `cloudflare`.
- Admission-specific keyed history (`operation_key LIKE 'admission:%' OR (origin='rated_admission_retention' AND operation_key IS NOT NULL)`): **0**; unresolved `rated_admission_retention` receipts: 0.

## The close

`--close --expect-generation 0 --expect-admission-sha256 … --expect-bytes-sha256 …`: exit 0, `writeState` `committed`, marker `closed` generation 1. The command ran 12:28:15.4-12:28:28.8 UTC, so `T_close` is **no later than 12:28:28.8**. Time Travel bookmarks (supporting recovery points, not timestamps): before `00001448-00000000-00005131-9bdafbebb408b081ef0e1dfa25907f19`, after `00001448-00000002-00005131-52b174df12a7cdf218d3ea49ba61224f`. Independent D1 `SELECT` readback: marker `closed/1`, `activated_at` NULL, 735 admissions with the same newest `updated_at`, 0 unresolved and 0 admission-keyed receipts, 0 moved parts.

## H-B after the close: proven

- Invocation logs: the last invocation completed before the close is the cron `1-59/2 * * * *` that ended at 12:27:30.791 (`ok`, 1.37 s); the next ones started at 12:29:29 (after `T_close`). No `non-ok` outcome in the window; no HTTP invocation between 12:25:29 and 12:29:29. Workflows: 0 active at 12:29:35 and at 12:32:38.
- Two stable `--status` reads under `closed` (12:32:57 and 12:33:08): the object ETag and size, the admission pin, the 735 of 735 row parity, the empty cohort, the manifest digest and every blocker were **unchanged** from the pre-close read. No re-pin was needed or made.

## The import and the STOP

`--import --expect-generation 1 --expect-manifest-sha256 260529a5… --expect-admission-sha256 ac860b27… --expect-bytes-sha256 206a9249…` at 12:33:17-12:33:32 UTC returned **exit 3, `parity_unreadable`, `writeState` `committed`, `retry` false** (Time Travel bookmark before `0000144a-00000000-00005131-c2416ab3521c8b02109cf959fa86f369`). The plan's stop condition applied (failed, unknown or unproven acceptance): no retry, no repair, no `--rollback-import`, no `--reopen`, no flip.

State read afterwards (independent `SELECT`s, and `--status` at the same instant):

- marker `closed` generation 1; admissions 735, newest `updated_at` unchanged; admission pin, object ETag/size and registry (absent) unchanged;
- `letterboxd/imports/` in D1 holds exactly **one** document: `letterboxd/imports/documents-manifest.json`, one part, 140 bytes, body `{"schemaVersion":1,"complete":true,"count":0,"inventorySha256":"4f53cda1…b945","keys":[]}`, ETag `260529a5…d6a4`, equal to the approved manifest digest;
- a **read-only diagnostic** of the importer's own parity through a binding that supports the call (not the operator's gate): `equal: true`, no difference, the stored manifest equals the planned one, ETag equals the digest.

So the data is exactly as intended; what is missing is the plan's acceptance step `--parity go:true` through the operator.

## Root cause (a defect of the operator, not of the data)

The delivered importer's `verifyParity` calls `db.prepare(sql).all()` with no `bind()` (`src/letterboxd-admission-documents-import.js`, the extra-key read). The production REST binding (`createPublishedBinding`, and the strict wrapper over it) exposes `prepare(sql)` with `bind()` only, so the call is a `TypeError` and the operator reports `parity_unreadable`. Every use of `verifyParity` in production (the import post-check, `--parity`, the flip) failed closed for the same reason; the flip could not have passed. The offline tests did not see it because their D1 stand-in supports `prepare(sql).all()` directly, and the earlier mocked-transport test did not run `verifyParity` through the production binding. The production `--status` did not call it, which is why the pre-close checks passed.

## Fix delivered for review (offline; supersedes the operator pin)

`directStatements` adds the direct `all`/`first`/`run` forms (an empty bind) on top of the strict binding, and `productionBinding` is the one construction used by the run and by the test. A new test runs the whole path (close, import with its post-check, read-only `--parity` go, flip, and the empty-cohort import of this day) through the real REST adapter over a mocked transport that answers from sqlite; removing `directStatements` reproduces exactly `parity_unreadable` (`read_failed`). The operator and the bytes digest change with the fix: the new pins come from the merged commit and replace the bytes pin above for any later `--parity` or flip. The flip needs its own owner GO on the new pins.

## State left (at the time of writing)

Marker `closed` generation 1 (every admission writer refuses before its first effect, so admissions wait and retry; nothing is lost), the empty complete manifest in D1, R2 untouched. The next step is the owner's decision: keep `closed` until the fixed operator is reviewed and delivered, then `--parity` and a separate flip GO on the new pins; or `--rollback-import` and `--reopen` under a separate instruction.
