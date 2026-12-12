# AIR-763: V1 with PASS-only retention, offline synthetic representative-scale measurement

12 Dec 2026, offline only. [ADR 0253](../../adr/0253-canonical-person-v1-pass-only-terminal-replica-retention-for-o3.md) (Accepted), code `0fd01f7` (PR 1455, delivered). **Synthetic rows only: no production read, no credential, no network, no real data, no real retention.** The measurement is reproducible with `node scripts/canonical-person-v1-scale-measure.mjs [scale]` (full run) and `... finalization [scale]` (isolated finalization, below); scale 1 = the dated production totals. It is not a test and not a gate. The script removes its scratch directories at the end (`AIR763_KEEP=1` keeps them).

Documentation impact: this report and its registry row. Architecture impact: none.

## What was measured, and why

The Controller flagged one open item before an exact live V1 GO can be requested: the retained replica copy, hash and verification costs at about 56k Person holders had never been measured. Question: do finalization (`VACUUM INTO`), the file hash, the verifier, the working-copy copy and the small-delta refresh stay cheap and bounded at production scale, and what resources does the whole V1 run with retention need? A figure below is a measurement on a local sqlite stand-in, **not** a threshold and not a prediction of live D1 latency. Two different measurements are reported and must not be mixed: the **original full run** (real O2, real V1 end to end; finalization is inside its single 2,348 s figure and was **not** timed on its own) and a **separate isolated finalization measurement** added after review (below).

## Synthetic composition (production-shaped, from dated evidence)

| Item | Synthetic | Dated production reference |
| --- | --- | --- |
| Person records | 57,803 | 57,803 |
| Proven human holders (after the real O2 operator) | 56,239 | 56,239 |
| Merged record groups | 1,564 pairs (legacy actor + TMDB actor sharing a trusted key) | 844 committed merges in the live O2 (the membership is what matters) |
| Credits (`film_person_credit`, same rows in `film_person_credit_record`) | 116,114 | order of 116k |
| Films | 13,000 | order of 12-14k |
| Physical `canonical_revision` person rows | 2,210 at seed time (sparse), 57,803 after the real O2 run | 2,210 at the live estimate |
| Key claims after O2 | 114,042 | n/a |
| Source SQLite size before the run | 57 MB | n/a |

Credits are random, each record credited at least once, 3 witnesses per class and `--key-probes claims` as in the live runs. `person_key_claim` and the other O2 tables were produced by the **real** O2 operator (`seed`, `preflight`, `run`), the V1 run is the real runner through its CLI entry point with `--retain-pass-replica`. The world had no concurrent movement, so no reconcile rounds ran; movement is exercised by the retention test, not here. Not representative: D1 request latency (a local sqlite subprocess answers), real credit/alias skew, the live write rate and wide-JSON roles pages.

## Results (scale 1)

| Phase | Wall time | Process RSS sampled after the phase (not a per-phase peak) |
| --- | --- | --- |
| Build the synthetic world | 3.5 s | 0.3 GB |
| O2 seed / preflight / run (world preparation, **not** part of V1) | 7,624 s / 135 s / 771 s | 1.3 GB |
| **V1 `--verify` with retention (capture, replay, grounding, finalization, report, publication)** | **2,348 s (39 min)** | **1.5 GB** |
| `verifyRetained` (digests, anchored report, compatibility) | 0.45 s | |
| SHA-256 of the retained file alone | 0.21 s | |
| `openWorkingCopy` (verify, copy, hash, schema/count/revision/marker check) | 1.16 s | |
| `refreshWorkingCopy` after 20 admitted Films | 0.77 s | |

- **Outcome:** exit 0, `passed` and `ok` true, eligibility all true (`readerUnserved` 0), 43 grounding calls attempted and observed, 0 failures, retention published. The process peak RSS over the whole measurement (including the O2 phases) was **2.1 GB**; the RSS column above is a sample after each phase, not the V1 peak. The V1 run itself used 540 s of user and 352 s of system CPU.
- **Sizes:** retained replica **157.7 MB** (`replica.sqlite`, 0400), manifest **1.7 MB** (it carries both full revision maps), private report **3.2 MB**, working copy 157.7 MB, O2 state directory 49 MB. A retained run therefore needs about **0.5 GB** of private disk (artifact, a second copy for the working copy, the V1 work replica of the same size while running, report and state) plus the `VACUUM INTO` temporary space of the same order.
- **Statements (logical, at the binding):** the capture reads 364 pages over 17 tables, grounding 566 logical statements (554 ok, 12 deliberate `absent_table`), the closure following 108 (budget 1,980, no rounds needed). The fence reads (three brackets of markers, per-table counts and the revision pages) are bounded by the existing estimate and were not separately instrumented here.
- **Scaling check:** the same V1 run took 90 s at 5% (3.0k records), 317 s at 20% (11.6k) and 2,348 s at 100% (57.8k): close to linear in records from 5% to 20%, steeper from 20% to 100% on this stand-in (the replica and replay are in-process and the stand-in answers each statement through a sqlite subprocess). The four steps timed after publication (verifier, file hash, working-copy open, small-delta refresh) were each below 1.2 s at every scale; the artifact checks scale with file size, not with the live source. **Finalization is not covered by that statement:** it was not timed separately in the full run, see the next section.
- **The small delta covers 20 admitted Films only:** 20 Film rows with their Film revision rows were inserted after the retained run and `refreshWorkingCopy` followed them in 0.77 s. **No Person revision was bumped**, so the Person closure refresh at scale is not covered by this step (the retention test covers it on a small world).
- **World preparation is not V1:** the O2 seed is superlinear on the stand-in (38 s at 5%, 352 s at 20%, 7,624 s at 100%). It is a one-off synthetic-world cost and was already performed live under its own GO; it does not apply to a live V1.

## Isolated finalization measurement (added after review)

Question: what does the finalization and publication path cost on its own at representative size? Method: `node scripts/canonical-person-v1-scale-measure.mjs finalization 1` builds the synthetic world (4 s) and **derives** rows into the O2 record tables with SQL (`person_record`, `person_record_alias`, `person_record_external_id`, `film_person_credit_record`, `person_key_claim`, `person_redirect`; the guard triggers are dropped on this throwaway copy only). This is a representative-**size** source, **not** an O2 output and not the replica of the full run: source 165.3 MB, and its finalized copy is 156.1 MB against 157.7 MB for the real run's replica, manifest 1.707 MB against 1.708 MB (the manifest holds the same 57,803 Person revision rows). The real `stageRetention` and `publishRetention` functions are then called directly, three times, with a synthetic fence, pins and an eligible synthetic evidence digest; no V1 and no O2 ran. Each primitive was also timed alone on its own copy of the same source. Warm file cache; a single machine.

| Step (3 repetitions) | Seconds |
| --- | --- |
| `VACUUM INTO` (sqlite session on the replica) | 0.41-0.44 |
| `PRAGMA journal_mode=DELETE` + `PRAGMA integrity_check` on the finalized file | 1.63-1.74 |
| read the finalized file and SHA-256 | 0.20-0.25 |
| **`stageRetention` end to end** (directory, `VACUUM INTO`, journal mode and integrity check, sidecar check, `chmod`, read and hash, manifest body and its digest) | **2.35-2.47** |
| `publishRetention` (envelope write and fsync, two renames) | 0.02-0.03 |

Finalization plus publication therefore costs about **2.4-2.5 s** at this size, dominated by `integrity_check` (about 1.7 s); it is roughly 0.1% of the 2,348 s full run and does not change its order of magnitude. An earlier draft of this report said every retention step was below 2 s: that was unsupported for finalization (about 2.4 s) and is corrected here. The WAL checkpoint equivalent is the `journal_mode=DELETE` pragma inside the integrity step; no separate checkpoint exists in the path. The isolated figures are on a derived source and say nothing about the live replica's page layout beyond the matching file and manifest sizes.

## Limits and what this does not prove

- A live run adds D1 request latency to roughly 1,250 logical statements; the earlier live full run issued 440 requests in about 2.5 minutes before its stop, so the network part is of the order of minutes, but the first fully passing live run will be the first real wall-time measurement. This report does not set a budget or a pass criterion for it.
- A no-movement world: it does not exercise fence movement, the closure refresh at scale, STOP paths or wide JSON-roles pages. Those are covered by the offline tests and by the live evidence of the earlier runs.
- The artifact and its digests here are synthetic and prove nothing about production state. The scratch directories of the original run (including the retained artifact, and the schema-source directory the test library creates separately) were removed **manually** after the run and the removal was verified (nothing from the run remained under the temporary directory); the script now removes them itself unless `AIR763_KEEP=1` is set.
- It does not retain real data, run V1 live, or authorize anything. O3 remains blocked.
