# AIR-622 E3b: family (b) import readiness check, 29 Nov 2026

**What this is.** One owner Read GO ("GO" in the executor session at 21:57 Madrid, after the handoff that named this exact artifact) for `scripts/identity-evidence-family-b-import.mjs check` only. No `apply`, no `readback`, no new capture, no writer or fence change. The private manifest stays outside the repository. This check is the preconditions of `apply`. A pass is not an import GO.

## Command and pins

- Checkout of the runner: `scripts/identity-evidence-family-b-import.mjs` and `src/identity-evidence-import.js` identical to `origin/main` `947237d2734312c3719b7779531001cdff3668d3`. Script SHA-256 `b55434dc72a2c909cf6dd2041ca66072beec4ba668f9ccbe797e200f34dbf0b8`.
- Manifest: private file of the 20:17 UTC candidate, run id `family-b-20261129T2017Z`, `cohortAt` `2026-11-29T20:17:03.286Z`. The runner recomputed the digest and required it to equal both the file and the command line: `1a1d84ef72db28d3c4dfb4da661f1ccaa2638b527e05d16eb502c553f1e5069a`.
- Manifest shape the runner accepted: family `b`, 355 chunks, 17,743 sources, 17,743 rows, D1 sources only.
- Worker version was not re-read in this check. The last recorded deploy of this `main` is version `228c6c50-dfec-40d5-9984-3a4cf1582905` (post-merge run of #1158). The check does not execute Worker code.
- The commit-time fence was not part of this runner's preconditions and was not probed again.

## Result

Returned at about 20:57 UTC (21:57 Madrid). Exit code 0. `preconditions.pass` true. `readiness` `absent` (no stored run of this id). `rowsAfterCohort` 0. `run` null.

| Check | Result |
| --- | --- |
| `import_schema_ready` | `ready` |
| `discovery_authority_d1_open` | generation **353148** (the same generation the candidate capture pinned) |
| `writer_on` / `writer_unbroken` `discovery_decision` | `on`, generation 2, `coverage_from` `2026-11-29T17:23:48.887Z`, unbroken |
| `writer_on` / `writer_unbroken` `discovery_owner` | `on`, generation 2, `coverage_from` `2026-11-29T17:26:22.560Z`, unbroken |
| `no_gap` both writers | coverage begins before the cohort |
| `history_count_readable` | 0 history rows with `written_at` after the cohort |

Transport: 9 requests, 0 write requests, 195,290 rows read, 0 rows written, `elapsedMs` 2,822. That is about 314 ms average over this short set. It is not a measurement of the 713 sequential staged-manifest reads an `apply` pays before the first lease renewal.

## Lease the L3 plan can name

Default lease 1,200,000 ms. Staged readback before the first renewal: `2×355+3` = 713 requests. The default tolerates 1,683 ms per request. The measured average on these 9 reads (314 ms) would put 713 sequential requests near 224 s, inside the default with margin. The runbook still treats that as a short-set holdpoint, so the plan keeps the default 20 minutes rather than tightening it to the 9-request average. `retries` 0. `--max-chunks` caps import chunks only. A `source_moved` stop is terminal and needs a new dry run and a new digest. An unknown write outcome is a STOP: read the receipts and the attempt before any agreed resume.

## What an L3 GO would still have to name

The digest, `cohortAt` `2026-11-29T20:17:03.286Z`, run id `family-b-20261129T2017Z`, this live readback (both writers `on` and unbroken, coverage before the cohort, generation 353148, `rowsAfterCohort` 0, `readiness` `absent`), the cohort age, and the 20-minute lease. The offline rehearsal of 28 Nov (about 6,700 requests, at most 101 statements and 80.5 KB per batch) remains the envelope reference for a different digest. This check does not authorize `apply`.
