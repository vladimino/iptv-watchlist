# AIR-622 E3b: import readiness of family (b), 28 Nov 2026

**What this is.** Two things recorded for the owner before any L3 GO: (1) a **live, read-only observation (L0)** of the two live writers and of the history written since the dry-run cohort; (2) the **measured work envelope** of the reviewed import runner (`scripts/identity-evidence-family-b-import.mjs`, dormant), taken by an **offline rehearsal** over a scratch database. No production write, no new capture, no activation, no import, no flag, Task or migration. The candidate digest below is the one of the [offline replay](air-622-e3b-replay-2026-11-28.md); it is for the owner's decision, not a GO.

## 1. Live observation, about 15:20-15:25 UTC (D1 `SELECT`s of database `iptv` through the read-only connector)

| Item | Observation |
| --- | --- |
| `identity_evidence_writer` | **0 rows**: neither `discovery_decision` nor `discovery_owner` has ever been activated (a writer with no control row is `off`, generation 0) |
| `identity_evidence_writer_change` | **0 rows**: no transition has ever been recorded for either writer |
| Discovery authority | `d1` / `open`, generation **339,555** (339,551 at the dry-run capture at 13:31:25 UTC; the generation moved by 4 with no history row written) |
| History written after the cohort | **0 rows** in `discovery_decision_history` with `written_at` after 2026-11-28T13:31:25.951Z (the scan read 185,601 rows, the same count as the capture) |

**Superseded:** this observation (0 history rows after the cohort, writers never activated) is dated 28 Nov 2026 about 15:20-15:25 UTC and no longer holds: a later read recorded in [PR #1097](https://github.com/vladimino/iptv-watchlist/pull/1097) found 57 history rows after the cohort (18 verified) at 16:04-16:09 UTC, so the gap is not empty and a fresh, separately approved read-only capture after both writers are `on` (a cohort not before the later `coverage_from`, a new digest) is needed; the digest below stays a historical candidate. The zero count is also an observation of `written_at`, not a proof of complete late coverage.

Reading. Family (b) imports only after both live writers are `on`, and neither has ever been turned on, so the import cannot run today. Between the cohort and the future activation there is a time gap: **no history row has been written in it so far** (0 after the cohort), but any row written before the writers are `on` would belong to neither the manifest nor the live evidence. The runner's `check` therefore refuses `apply` when such a row exists, and an empty gap is reported, not hidden. If Discovery writes history before activation, the preferred course (handoff of 28 Nov) is one writer activation package for both writers and a fresh, separately approved read-only capture taken after they are `on`, not a silent acceptance. This observation does not authorize an activation.

## 2. Measured envelope of the import runner (offline rehearsal)

Rehearsal: a scratch sqlite database from the real migration chain, loaded with the source rows of the frozen dry-run capture (history and the two intents, not the current decisions: none is a source), the Discovery authority at `d1`/`open`, both writers `on` with live coverage beginning before the cohort, the **real replay manifest** (candidate digest `0aafbffce38f68371779c4d92859ecda81565e7c805c88dcb23c8f8b7f960050`, 348 chunks, 17,351 sources and rows), the real runner, and a fake D1 REST endpoint over the scratch database. Sequence: `apply --max-chunks 100`, `apply` (resume), `apply` again (idempotent), `readback`.

| Item | Measured |
| --- | --- |
| Result | `complete`, 348 receipted chunks; `stagedKeys` 17,351 = `inserted` 17,351, `already_imported` 0, `live_covered` 0, `reconstructed_equivalent` 0 (`equivalentsMatchReceipts` true); the repeated `apply` changed nothing |
| D1 REST requests, whole import | about **6,700**: 701 write batches (one atomic request each: the staging batches, one per chunk, the run row, the seal, one atomic batch per chunk of the import, and the lease and completion updates) and about 6,000 strict single-statement reads (staging verification and the per-chunk reads) |
| Write batches | 54,148 statements and 43.1 MB in total; **at most 101 statements and 80.5 KB per batch** (D1's statement limit is 100 KB per statement; the ER bounds are 2,000 statements per batch) |
| Rows written (local `total_changes`) | about 71,000 in total (staging and ledger rows, trigger rows included). On D1 `rows_written` also counts index writes, so the production figure is higher; it is a measurement, not a threshold (Workers Paid baseline) |
| Local wall time | about 40 s over local sqlite; on production it is bound by about 6,700 round trips to the D1 REST endpoint, not by computation |
| Resume | the first invocation (100 chunks) took 3,988 requests including staging and sealing; the resume took 2,711 requests for the remaining 248 chunks (each invocation also pays the whole-manifest staged readback once); the third `apply` and `readback` took about 20 and 16 read requests |

The rehearsal proves the runner and the ER operators import the real manifest end to end against the real source rows, with the guards passing, and that stop and resume behave as documented (offline tests: a bounded invocation resumes, a changed source stops the run terminally as `source_moved` with its chunk uncommitted, a gap or a writer not `on` refuses `apply` with no write request). It does not prove production latency, production rows still equal the captured ones, or that anything has been written there.

## 3. What an L3 GO must name, and the sequence

1. The owner's decision for exactly the manifest digest above (or a fresher one if a gap makes a new capture necessary), its `cohortAt` 13:31:25.951 UTC and run id `family-b-replay-20261128133125`.
2. A live readback that both writers are `on` (and when each live coverage began), ECM and ERM, and `check` passing immediately before the GO: the authority `d1`/`open`, no gap, `rowsAfterCohort` stated.
3. The envelope above (about 6,700 requests, 701 atomic write batches, at most 101 statements and 80.5 KB each), the lease (default 20 minutes: the claim is followed by about 699 sequential readback requests before the first renewal, which the lease tolerates at up to about 1.7 s per request; the real latency is a timing holdpoint measured by `check` before the GO), `retries: 0` (no chunk is re-sent) and the stop/resume plan: `--max-chunks` caps import chunks only (every invocation re-reads the whole staged manifest once under the lease), `apply` resumes, a failed chunk is classified read-only (`lease_expired`, `source_moved`, `sources_hold`) and leaves the run `running`; the diagnosis is advisory (it is taken on the next currently un-receipted chunk, and a lost reply or a temporarily absent receipt does not prove that nothing committed, ADR 0202), so an unknown write outcome is a STOP and the exact receipts and attempt are read back before any agreed resume.
4. The activation of the two writers is its own gated change (a writer activation package), not part of this runner and not authorized here.
