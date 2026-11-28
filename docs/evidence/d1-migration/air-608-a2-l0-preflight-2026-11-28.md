# AIR-608 (A2): L0 preflight on the delivered `main` (28 Nov 2026)

Dated, side-effect-free preflight for [AIR-608](https://trello.com/c/MSlOAAGR) on `main` `2835c504788d7a701996019fa47d0e0dcec8af87` (the squash merge of [PR #1082](https://github.com/vladimino/iptv-watchlist/pull/1082)), taken after the offline delivery and before any plan GO. It is **not** a production GO, not a close/import/flip authorization and not current readiness: every value is dated and is read live again before a GO. Times are UTC (Europe/Madrid is UTC+1). Nothing was written to R2 or D1; no source fetch, flag, Task or Access change.

## Pins of the delivered code

| Pin | Value |
| --- | --- |
| `main` commit | `2835c504788d7a701996019fa47d0e0dcec8af87` (post-merge Deploy to Cloudflare SUCCESS per the card) |
| Bytes digest (`--expect-bytes-sha256`, 15 files) | `206a9249ae28fc860c2216713bb4b09cd9c95860b634c466d5e0674cacb17516` |
| Operator file SHA-256 | `dfea455862952637aa1c82045fed8a14d8af5d55cc0be0ec6150d625d51f3e52` |

## Method and read scope

`node scripts/letterboxd-admission-cutover-production.mjs --target iptv --status` from a clean checkout of that commit, with the D1 REST token and the bucket-scoped **Object Read** pair from the session environment (values never printed). Scope, as authorized by the owner on the card: D1 `SELECT`s of the operator's state reads (strict, no retry); R2 HEAD, GET, HEAD of `letterboxd/admissions/verified-films.json`, HEAD of `letterboxd/imports/registry.json`, one paged `list` of `letterboxd/imports/` and `get` of the moved families only; output is counts, ETags, digests and generations. Plus read-only Cloudflare API reads (Workers deployments, Workflow instance counts, a telemetry `calculations` count by version) and D1 `SELECT`s. `writes: false`, `writeState: none`.

## Result of `--status` (exit 0, no blocker)

| Fact | Read |
| --- | --- |
| Schema | **55** |
| Admission marker | `r2`, generation **0**, `activated_at` NULL |
| Ratings / Film-Person | `d1`/`open` (Ratings generation 4756) / `d1`/`open` |
| **Original admission freeze** (`verified-films.json` vs `film_rated_admission`) | object ETag `4111f906a7c9602b11fae2b3cc7ee3a0`, **182,685 bytes**; **735** entries, **735** verified, **735** agree, R2-only 0, D1-only 0, mismatch 0, unknown identity 0; kinds: inferred 703, diary_page 27, rated 5; P4 unlinked 0, P5 unmarked 0, P7 unhealthy 0; R2 and D1 fingerprints equal (`f25cfa351394fc2f821d34ff742f2c05949f3bc1da84397631aa3e4c43d09642`); D1 rows 735, newest `updated_at` `2026-11-28T09:34:21.696Z` |
| **Admission pin** (this instant; a new admission changes it) | `ac860b2798a29d69749c8c739107ec17284c085bc01346041346a9cf8a6d81db` |
| Registry projection `letterboxd/imports/registry.json` | **absent** (ETag null) |
| **Moved R2 cohort** (`letterboxd/imports/`) | **0 documents**, plan not blocked; admitting candidates 0, chunk intents without receipt 0. Manifest digest of this (empty) cohort `260529a5d7e10d3eee388d43c3f9d3d9658acd83df2af38f4299db4c3c46d6a4` (inventory digest `4f53cda1…b945`, the digest of an empty key list). An empty cohort still ends with a complete manifest at the import (missing is not empty); so the A2 import would currently move **no document** and write the manifest only |
| Moved D1 copies | **0** |
| Diary check queue `letterboxd/facts/scans/diary-identity.json` | present, films 0, backlog 0, link intents 0, reservations 0; version (ETag) `3376d5829f2f396844ac859877dea470ff1084b88464f77a3522ec4889840af5` |
| Unresolved `rated_admission_retention` receipts (`pending`, `failed`, `unknown`) | **0** |
| C2 | control `active` (generation 1, revision **2**); rated scope enabled, activated, bootstrap `done`, cutoff `2026-11-28T04:00:00.000Z`, revision **1**; the only scope; `c2.problems` empty |
| `H1_RULES` | empty |

## Admission-specific keyed history

The prerequisite is **admission-specific**, not a global zero-keyed-receipts rule (unrelated C2 keys are expected): `SELECT COUNT(*) FROM canonical_write_receipt WHERE operation_key LIKE 'admission:%' OR (origin='rated_admission_retention' AND operation_key IS NOT NULL)` returns **0**. For context, 187 receipts carry an `operation_key`; all are origin `catalog_enrichment`, state `applied`, none is an admission. The wording of the 28 Nov revision-2 evidence ("no receipt carries an `operation_key`") must be read as admission-specific only. Unresolved admission receipts: 0.

## Deployment, Workflows and leases (read-only observations, dated)

| Fact | Read |
| --- | --- |
| Worker `iptv` active deployment | one version `08bc672d-a18a-4d00-9685-edb5b956ab67` at **100%**, deployed 12:06:59 UTC; previous deployments `b546bc93…` 11:48:37, `c77b6143…` 11:24:58, `4a900de1…` 11:03:28 (each 100% in its time): every deployment is a full cut-over, no gradual split |
| Workflows (`iptv-letterboxd`, `iptv-catalog-enrichment`, `iptv-producer`, `iptv-epg`, `iptv-discovery`, `iptv-prediction-start`) | **0 running, 0 queued, 0 paused, 0 waiting** in all six. `iptv-producer` carries 52 historical `errored` instances (not running), the others none |
| Letterboxd Sync mode | `cloudflare` since `2026-11-23T04:38:44.302Z`; executor mode document `external` |
| Ratings run document | `finished`, started `2026-11-28T09:31:00.807Z`, updated `09:35:35.047Z`; orchestration document last updated `2026-11-22T16:00:36.918Z` |
| Catalog-enrichment ticks | **0** open (no unfinished tick) |
| Telemetry, last 3 h | events by script version: the seven versions deployed in the window each appear with their own counts; this is a count of events, **not** a drain proof |

## Not yet proven (each stays a NO-GO input until shown at the time of the plan)

- **The drain.** Nothing here proves that no invocation of the admitting writers that started before a future `T_close` is still running. That proof is the post-close holdpoint H-B of [the plan](air-608-a2-plan-and-l0-preflight-2026-11-28.md#proposed-authorization-two-owner-decisions-the-post-close-drain-is-a-holdpoint-not-a-message): the actual close and readback times are `T_close` (the Time Travel bookmark is supporting evidence only), the invocation logs by version, the Workflow listing, the owner request logs and the leases are read again after it, the close ETag/size and row parity are **compared** with the post-drain snapshot (any divergence is a STOP, the pin is never silently replaced), and only then two stable `--status` reads under `closed`. Before the import the absence of the D1 manifest is expected, so `--parity` is an acceptance check **after** the import, not a gate before it.
- The values above move: admissions are written naturally (735 rows now), so the admission pin must be re-taken after the drain evidence.
- Telemetry shows events per version; a per-invocation wall time analysis of the writers is part of H-B, not of this preflight.
- Natural acceptance (a real Diary/Watchlist admission after the flip, evidence row, no R2 writer, enrichment together with AIR-607) is unproven and follows the flip.
