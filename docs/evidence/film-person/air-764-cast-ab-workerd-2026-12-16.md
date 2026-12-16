# AIR-764 — offline A/B of the canonical cast credit selection statement (workerd)

16 Dec 2026. Offline. Synthetic fixtures only. No production read or write, no remote binding or credential, no deployment, flag, migration or Task. No change to a production reader, cap, response shape, schema or registry: the variants exist only as patches under [air-764-cast-ab/](air-764-cast-ab/) applied to throwaway build trees. `person_reader.ready` stays false. The peak-memory gate stays open and G8 stays with Predictions. This is not an implementation proposal for production and not an acceptance.

Baseline: `main` 0c08cb3 (fixtures and harness of the [attribution slice](air-764-memory-attribution-workerd-2026-12-16.md)). Every arm is its own build of that tree (`node build.mjs`), served by `scripts/cohort-memory-workerd.mjs --root <tree>` in the strict config. `dist/server/workflow-entry.js` is a 1,401-byte wrapper with the same digest `176aec395ea50bad` in every arm; the arms differ in `dist/server/index.js`, so that is the identifying digest: base `3d0f09663151b7bc`, A `acf7b48c607e2ca8`, A2 `c0a259ce96117651`, B `a2c07e84607fe99c`, A3 `02992e67cf81c085` (prefixes of sha256). wrangler 4.151.1, workerd 1.20261012.1, Node v22.23.5. All arms were measured on the same day and machine in interleaved order, three rounds (unprofiled) or two (profiled); they are one pinned baseline against its variants, not a comparison with the historical matrices.

## Hypotheses and variants

The accepted attribution measured about 27.7 MiB allocated per programme request under the `catalogEmbeddedCast` + `readBatch` call path, dominated by `_send` and `join` of the d1 binding, and conjectured that this follows the 8,501-byte statement text sent once per Film. Two independent hypotheses:

- **A (statement text).** The canonical reader knows the mode before the batch (`CAST_SQL` proof), yet each statement also carries the two legacy probes. Variants, all through the shared generator pieces (`CANONICAL_CREDIT_PROBE`, `CREDIT_ARGS`, `CREDIT_COLUMNS`; no second copy of the credit SQL):
  - **A**: the canonical arms only (`CANONICAL_CREDIT_SELECTION_SQL`).
  - **A2**: A, and the name-facts and original subqueries (`PERSON_NAME_FACTS_SQL`, `PERSON_ORIGINAL_SQL`), repeated once per role arm, computed once over the union of the two arms (same rows: they are evaluated only for holders the arms already limited).
  - **A3**: A2 plus a guard row. A and A2 drop the legacy arms, and with them the legacy rows that the baseline statement returns when the marker flips to legacy after the `CAST_SQL` proof (see Parity). A3 keeps the same-statement mode guard by returning one row of rank -1 when the mode is not `canonical`; the reader refuses (`canonical_read_unavailable`) on it.
- **B (outer columns).** The outer `SELECT c.*` projects `rank` and `ordinal`, which the reader never consumes, through to JavaScript row objects. B selects only the consumed columns (`name` kept: a legacy row would still need it).
- AB combined only if both A and B were useful. B was not (on the control evidence), so AB was never measured and no AB patch is published.

No migration, view, cap, API, shape or shared-reader change; `film-aggregate.js` keeps `CREDIT_SELECTION_SQL`. The build wiring (`build.mjs`) lists the imported names of the scoped module, so each patch also adds the new name there; without it the first A and A2 builds served a 69-byte error body and the harness rejected them.

## Static and SQL-level results

Same inputs: the statement as the reader sends it (outer `SELECT c.*, holder_revision`), parameters (film, 201, film, 201), bytes by UTF-8 length.

| arm | statement bytes | vs base | VM steps film `tmdb:1001` control / e6 / dense50 | credit-table seeks | full scans |
| --- | ---: | ---: | --- | ---: | ---: |
| base | 8,501 | | 3,766 / 5,729 / 14,945 | 4 | 0 |
| A | 6,572 | -22.7% | 3,699 / 5,584 / 14,611 | 4 | 0 |
| A2 | 5,294 | -37.7% | 3,699 / 5,584 / 14,611 | 4 | 0 |
| A3 | 5,429 | -36.1% | 3,736 / 5,699 / 14,915 | 4 | 0 |
| B | 8,570 | 0 | not applicable (outer projection only) | | |

VM steps come from `sqlite3 .stats on` (SQLite 3.45.1, not D1: the offline step count of the same statement; D1 billed rows read and D1 VM metadata are **not** measured here and would need a D1 run, which is out of scope). The index search profile on the credit table is the same in every arm; only the legacy arms' name lookups disappear. Sort operations are 9 in base and A3, 10 in A and A2.

Row parity over every Film of each fixture (1,101 Films per fixture, rows in order with `name_facts`, `original`, `holder_revision`): base, A, A2 and A3 return identical rows on `control`, `e6` and `dense50`; B equals base. In-process SQLite wall time is not reported as a result (the first arm run pays statement preparation, so order biases it).

## Workerd results (unprofiled, strict entry, sampled heap)

Peak sampled used / committed MiB (a floor, as in the attribution evidence), samples 6-20 per run, local workerd with no memory cap. Response bytes and per-route cast hashes match base in every matched valid pair (the invalid baseline case below has no valid pair).

| fixture | scenario | base | A | A2 | A3 | B |
| --- | --- | --- | --- | --- | --- | --- |
| control | programme | 49.4 / 69.3 | 52.1 / 72.8 | 48.4 / 68.6 | | 49.4 / 69.8 |
| control | three at once | 76.5 / 108.6 | 75.2 / 112.4 | 73.5 / 109.1 | | 76.6 / 108.9 |
| e6 | programme | 64.1 / 109.7 and 76.0 / 109.4 | 57.5 / 109.9 | 59.3 / 109.2 | 60.2 / 108.8 | 72.4 / 109.1 |
| e6 | three at once | 78.9 / 118.2 and 77.9 / 118.8 | 79.6 / 118.9 | 67.7 / 114.2 | 72.8 / 117.0 | 93.1 / 126.9 |
| e6 | three at once x2 (6 requests) | 101.8 / 138.4 | | | 91.2 / 147.4 | |
| dense50 | programme | 95.2 / 144.7 | | | 71.2 / 136.9 | |
| dense50 | three at once | 88.6 / 176.3 | | | 108.4 / 161.3 | |
| dense50 | three at once x2 | invalid (see above) | | | 106.1 / 180.2 (3 missed samples) | |

**Invalid baseline case.** The `dense50` / three at once x2 baseline run is `ok:false` in the cases file (one `/api/catalog/available` request returned 500, 17 of 18 responses, an extra response hash). Its earlier figures (123.6 / 182.8) are failure evidence, not a measurement, and the pair with A3 is excluded from every conclusion; that cell is unproved. Attempt accounting: 43 case entries = 39 summaries (38 valid, 1 failed summary, the one above) + 4 entries without a summary (see Limits).

**No effect on the sampled peak can be claimed.** B was measured unprofiled on `control` and `e6` only; its profiled run on `e6` failed, so its negative allocation result rests on the `control` profile alone. The two base repetitions of `e6` programme differ by 12 MiB used, more than any arm difference, A3 is higher than base in some cells and lower in others, and committed heap is flat where it is least noisy (about 109 MiB on `e6` programme in every arm). The sample count and spacing (longest gaps in the case file) cannot resolve a difference of the size the allocation volume suggests. Latency is descriptive only: `dense50` programme wall time base 3,063 / 2,491 / 2,328 ms against A3 2,315 / 2,238 / 2,169 ms, `e6` programme base 1,717 / 1,504 / 1,428 against A3 1,783 / 1,774 / 1,655 (arms were run once each, with different orderings and background load).

## Allocation volume (profiled, 2 rounds, per programme request)

Sampling profiler as in the attribution evidence: allocation volume including collected objects, not peak, not retained, not reclaimable memory.

| arm | statement bytes | allocation under `catalogEmbeddedCast` + `readBatch` (control / e6 / dense50) | `_send` + `join` under it (control) | whole request (control / e6 / dense50) |
| --- | ---: | --- | --- | --- |
| base | 8,501 | 27.7 / 27.7 / 27.7 | 18.0 + 8.9 | 69.8 / 112.9 (113.5) / 196.4 |
| A | 6,572 | 21.7 / 21.6 / | 14.0 + 6.9 | 64.1 / 107.2 / |
| A2 | 5,294 | 17.4 / 17.7 / | 11.2 + 5.6 | 59.2 / 103.8 / |
| A3 | 5,429 | / 18.0 / 18.1 | | / 103.9 / 187.1 |
| B | 8,570 | 27.9 / | 18.1 + 9.0 | 69.6 / |

The credit call-site allocation falls in proportion to the statement text (A 22% less text and 22% less allocation; A2 38% and 37%; A3 36% and 35%), independent of credits and fixture. That supports the accepted hypothesis that the fixed part is statement payload (the `join` figure equals 1,102 statements x statement bytes: 8.9 MiB at 8,501 bytes, 5.6 at 5,294), and it is a measured causal result of changing the text, not of an inference from top frames. It lowers whole-request allocation by about 6-10 MiB per programme request (A3: about 9 MiB on `e6` and `dense50`, 8% and 5%), which leaves the credit-row part (about 2.4 KiB per row, the response and the projection) untouched. B changes nothing measurable (27.9 vs 27.7, 69.6 vs 69.8), measured on `control` only; its statement is 69 bytes longer than base.

## Parity

- Existing core cases, run on each arm tree: `canonical-catalog-reader`, `canonical-person-credit-reader-mode`, `canonical-person-film-revision`, `film-person-credit-rank-candidate` and `film-person-credit-rank-profile` pass on base, A, A2 and B; the first four pass on A3. These cover legacy and canonical modes, named, unnamed and partial credits, the rank probes and their budget and refusal paths, and the credit-driven Film revision. `film-person-credit-rank-profile` and the rank candidate test build their own statement from `CREDIT_SELECTION_SQL`, so they do not exercise the statement text of A, A2 or A3; `canonical-catalog-reader` and `canonical-person-credit-reader-mode` reach it through the reader. `catalog-available-retention` fails with exit 1 on base too in this container and is not used. `watchlist-routes` and the redirect, claim and Film/Person revision race cases of the reader's own tests ran as part of those files only; the real writer race after selection was **not** re-run as a separate experiment and the full core suite was not run per arm.
- **Mode flip after the opening proof (all arms).** At SQL level only: with a legacy credit on a Film and the marker moved to `legacy` between the `CAST_SQL` proof and the credit read, the base statement returns the legacy rows (1 row, `name_facts` null), A and A2 return no rows, A3 returns its guard row (1 row, rank -1). That intermediate difference is **not** observable through the actual reader: `catalogEmbeddedCast` ends with the closing `CAST_SQL` fence (mode and generation must equal the opening proof) before any cast is served, and the marker generation only increases (a flip and flip-back is generation +2). The earlier claim that A and A2 "serve an empty cast silently" is withdrawn. New focused regression [tests/air764-cast-flip-race.mjs](../../../tests/air764-cast-flip-race.mjs) (registered as core) drives the real `catalogEmbeddedCast` against a local D1 stand-in that flips the marker just before the first credit batch: no flip serves the canonical cast (actors 190, 191, 192); a canonical Film with zero credits serves an empty cast; flip to legacy and stay, and flip to legacy and back (generation +2), each with and without legacy credits, are refused with `canonical_read_unavailable` and no partial cast. It passes on base, A, A2, A3 and B. Sensitivity with the closing fence removed (copies, restored): base and A2 serve a cast after "flip to legacy and stay with legacy credits"; A3 refuses that case (guard row) but still serves after flip-back (generation +2), so the guard does not replace the closing generation fence. Both fences must be preserved in any implementation; A3's guard only fails closed earlier, a behaviour that needs no owner decision beyond review since the externally visible refusal is unchanged.
- Not demonstrated: full parity for A3 on the real writer race after selection (redirect, stale revision and claim cases beyond the existing reader tests) and the route-level zero-write checks were not re-run for A3; they are deferred to an implementation PR, which would also have to replace the A2/A3 SQL `.replace` surgery in the patches with an explicit option of the shared generator.
- Reproducibility (runnable): `node scripts/air764-cast-ab-sql-check.mjs <fixture>/canonical.sqlite` builds each arm from `src/` plus its published patch in a temp copy, extracts the **outer** statement from the patched reader, and prints UTF-8 bytes, per-Film row parity over all 1,101 cohort Films, VM steps, full-scan steps and credit-index seeks for `film:tmdb:1001`. Captured output for `control`, `e6` and `dense50` (fixture sha256 prefixes `3301aead39c7b3ac`, `8031252fbbb469dd`, `86fe1a6209d9a3d0`): [air-764-cast-ab-sql-check-2026-12-16.json](air-764-cast-ab-sql-check-2026-12-16.json). Result: 0 Films with differing rows between base, A, A2, A3 and B on every fixture (rows 2,205 / 20,356 / 55,002); statement bytes base 8,501, A 6,572, A2 5,294, A3 5,429, **B 8,570** (the narrower outer column list is 69 bytes longer than `c.*`, so B sends more text, not less; the earlier 8,501 figure for B was wrong and is corrected); credit-index seeks 4 and no full scan in every arm; VM steps control/e6/dense50: base 3,766 / 5,729 / 14,945, A and A2 3,699 / 5,584 / 14,611, A3 3,736 / 5,699 / 14,915, B equal to base. The parity compares the consumed columns only (rows of rank below 0, the A3 guard row, are excluded).
- Config pinning: `--root` serves the bundle of another tree, but the strict configuration is derived from `wrangler.jsonc` of the harness checkout. The `wrangler.jsonc` of every arm tree was verified byte-identical to the harness checkout's (`cmp`), so every arm ran the same configuration.
- Legacy mode is untouched: `catalogEmbeddedCast` returns before any credit read when the proof is not `canonical`, and no arm changes that path. No observed net state change on read: every valid run has `noObservedStateChange` (270 D1 tables and the R2 index).

## Recommendation

- **Reject B** (no measurable effect, no change in bytes or allocation).
- **A and A2** are not rejected for a silent empty cast (withdrawn above); they are superseded by A3, which keeps the same-statement mode guard.
- **A3 is the smallest variant with a proven effect on its target**: 36% fewer statement bytes, about 35% less allocation volume under the credit call site (about 9.7 MiB per request, about 19 per programme plus Watchlist page load), no change in seeks or full scans, VM steps 0.2-0.8% lower, row- and response-identical on all fixtures. Its sampled-peak effect is **not** demonstrated, D1 billed reads are not measured, and an implementation must keep the closing mode and generation fence and use an explicit generator option instead of SQL string surgery. If peak memory is the goal, the credit-row part (about 2.4 KiB allocated per row, the 4-10 MB responses) is the larger lever and is not touched by any variant here; the next minimal variant to test would act there (for example a cheaper per-credit name projection) without changing caps or shape. No variant removes provenance or name facts.
- Peak-memory and G8 remain open; a safe margin is still not proven.

## Limits

Modelled fixtures; one machine; sampled heap is a floor; the profiler measures volume; arms run once or twice each, interleaved but not randomized, with background load varying; SQLite VM steps are not D1 metrics; the real writer race was not rerun; 4 case entries have no summary (`failed:true`: B `e6` programme in `ab.jsonl` and three `ab2.jsonl` runs, base `dense50` programme, base `e6` three at once x2 and A3 `dense50` three at once x2; the cause is proven only for the ab2 runs that ended with `database is locked` while the harness read the local D1 after a heavy run, the B run's cause is not recorded). The two earliest A and A2 builds that served a 69-byte error body (missing import above) were rejected by the harness before any case was written and are not in the file; and were rerun; the harness now retries only SQLITE_BUSY reads, eight times, 0.5 s apart. The case file lists the failed attempts. The `--root` option and the retry are the only harness changes.

Compact per-case summaries: [cases file](air-764-cast-ab-workerd-2026-12-16.cases.json).
