# AIR-591 functional and performance readback of the Predictions auxiliary state, second slice (28 Nov 2026)

Scope: the L0 and offline slice of the [AIR-591](https://trello.com/c/4QzVYakE) handoff of 28 Nov 2026. It follows the [first L0 readback](air-591-post-cutover-l0-readback-2026-11-28.md) and compares with the [R2 baseline](air-554-cutover-2026-11-24.md). Sources: Worker `iptv` telemetry through the Cloudflare API connector (`dry: true`), `SELECT`-only statements on D1 `iptv`, and offline test runs on `main` `6f4d8fab`. No Task, run, flag, lease, R2 or D1 write and no GET of a Worker route. Film ids, bodies and tokens are not recorded.

**Pins.** D1 first pin T1 = 2026-11-28T22:06:44Z (23:06 Madrid) for the marker, stage, outbox and per-film join; D1 re-pin T2 = 22:23:46Z for the stage, outbox, terminal-run to event join and interrupted runs. Telemetry cutoffs: 22:23:20Z for `prediction_step_timing` and `prediction_start_prepared`, 22:22:27Z for `prediction_aux` over the interval after the first report. The earlier 22-pointer sample is not reused. Run `6bb6a77d` (created 21:43:36Z) was `running` at both pins and is outside the terminal cohort.

## Verdict by criterion

| Criterion | Result |
| --- | --- |
| Marker `d1`, generation 2 | PASS at T1 and T2 |
| Outbox states | PASS at T2: 935 `delivered`, 0 `pending`, 0 `quarantined` |
| `prediction_aux*` log events | PASS for 24 Nov 09:08 UTC to 28 Nov 22:22 UTC (two queries with the same predicate, none capped) |
| Stage | OPEN: 1 row at T1 and T2 held by the open run `6bb6a77d`; current ownership is not evidenced; drain after that run terminates is not read |
| Per-film durable result | PARTIAL: pointer presence per film is evidenced; that the pointer holds the submitted content is not |
| Source and manifest, recovery | PARTIAL: row counts and offline tests; production digest readback and a real-incident recovery OPEN |
| Events exactly-once | PARTIAL: D1 outbox identity parity PASS; journal parity OPEN (Access) |
| Imported history (851 rows) | PARTIAL: D1 side reconciles to 851; journal side OPEN (Access) |
| Results routes against D1 counts | OPEN (Access) |
| Performance against the baseline | OPEN: descriptive, non-comparable measurements below |
| Quality and research indicators | OPEN: no actual ratings for the cohort, no MAE claimed |
| Retirement, frozen objects, credential, private captures | Not started, owner-gated |

## Access limitation

The session has no Access token. `cloudflared` was absent; as the [skill](../../../.claude/skills/cloudflare-access-read/SKILL.md) prescribes, the release binary was installed to `/tmp` and `cloudflared access login` was started in the background with its output in a scratch file. The single-use sign-in link was obtained and given to the owner in the chat only, never in the repository. At the time of writing no token has arrived (`cloudflared access token` returns none), so the GETs below are unexecuted. This is a wait for the owner's sign-in, not a request to change Access. If the session ends first, these safe GETs are handed to an authenticated coordinator:

1. `GET /api/events` pages (newest first) over the bounded cohort below, and `GET /api/enrichment/runs`, `/api/enrichment/status`, `/api/enrichment/view`; all are audited read-only ([read side effects](../../reference/api/read-side-effects.md), `tests/get-write-audit.mjs`).
2. Compare them with the D1 numbers of this page, re-pinned at a new T; the plan of the first report is unchanged.

## Events, D1 side of the bounded cohort

Cohort by original `at`; "imported or pre-cutover" is `at < 2026-11-24T08:22:18.521Z`.

| Cohort | kind | delivered | distinct `event_id` | compacted payloads |
| --- | --- | --- | --- | --- |
| imported or pre-cutover | `start` | 207 | 207 | 199 |
| imported or pre-cutover | `stop` | 562 | 562 | 49 |
| imported or pre-cutover | `skipped` | 82 | 82 | 0 |
| post-cutover (`at` 2026-11-25T06:27:31Z to 2026-11-28T21:35:30Z) | `stop` | 9 | 9 | 0 |
| post-cutover | `skipped` | 75 | 75 | 0 |

- The imported cohort is 207 + 562 + 82 = 851, the number recorded at the cutover.
- No `journal_key` occurs twice (0 groups) and none is null. This is D1 identity parity, not journal parity.
- Per-run join at T2: the 9 terminal run documents (`complete` or `partial`, `updated_at >= 2026-11-24T09:08:00Z`) each have exactly one `kind='stop'` row (9 with one, 0 with none, 0 with more); no post-cutover `stop` row belongs to a non-terminal run (0).
- Interrupted runs and the absence of their Events: 243 `interrupted` documents since 24 Nov 09:08 UTC, all with `reason = stopReason = lease_expired`; 242 carry `recoveredByRunId` and 1 does not; 0 `stop` rows belong to any of them. This matches the recovery path: a run found with an expired lease is closed as `interrupted` and bound to its successor without a terminal Event, and `tests/prediction-aux-worker.mjs` asserts "recovery of an expired lease emits no terminal Event for the predecessor" and that its late completion is refused with no journal item. The statement is limited to this cohort and to this stop reason; Events for other stop reasons ([events](../../reference/domain/events.md)) were not exercised in it.
- Not done: the forward check against `GET /api/events` and the reverse anti-join need the Access sign-in. No `superseded` row exists. Historical starts: 207 imported, none after cutover.

## Stage

One `prediction_batch_stage` row at T1 and T2. Run `6bb6a77d` is `running` with 4 of 5 films submitted (`submitted` and `results` hold 4), created 21:43:36Z; its last telemetry step is 21:54:12Z and no `prediction_step_timing` line follows through 22:23Z. The runner lease TTL is 12 minutes (`leaseTtlMs` 720000), so that lease has lapsed at both pins unless renewed by a step absent from the telemetry. The stage is transferable ([ADR 0194](../../adr/0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md)); the row's origin run id is provenance, not proof of current ownership, and no lease-validity readback was done. Whether the row belongs to a stalled run or will be dropped by the next run's recovery is OPEN until a natural readback after that run terminates or is recovered. The pass records, without diagnosing, that no prediction step ran between 21:54:12Z and 22:23Z.

## Results, D1 side

Runs with `completedAt >= 2026-11-28T18:00:00Z`, terminal at T2: 8 `complete` and 1 `partial`.

| Status / stop | Runs | created | recalculated | failed |
| --- | --- | --- | --- | --- |
| `complete` / `manifest_spent` | 8 | 32 | 0 | 2 |
| `partial` / `api_error` | 1 | 0 | 0 | 0 (pending was the queue remainder) |

Predicates and join keys (T1): `prediction_run.document_json` `$.results` through `json_each`, `key` = film id and `value` in (`created`, `recalculated`), joined to `prediction_pointer.film_id`, with `p.updated_at >= $.createdAt` and `length(content_sha256) = 64`; `prediction_pointer` filtered by `updated_at >= 2026-11-28T18:58:00Z`; `prediction_lineage.replaced_at >= 2026-11-28T18:58:00Z`; `prediction_run_manifest` by the 8 `complete` run ids.

- 32 created results, 32 with a pointer, all 32 with `updated_at` after the run's `createdAt` and a 64-hex digest. That evidences pointer presence and a plausible time and digest format per film; it does **not** prove that a pointer holds the submitted content (no body or digest comparison), so the criterion is PARTIAL.
- `prediction_pointer` rows since 18:58Z: 36 at T1 and T2, each with a distinct `r2_key` and a digest. The 4 beyond the 32 were written 21:50:52Z-21:53:17Z inside the open run `6bb6a77d` and are not attributed to a terminal run. 0 pointer rows between 24 Nov 09:08 UTC and 18:58 UTC on 28 Nov.
- `prediction_lineage` rows replaced since 18:58Z: 0, consistent with `recalculated = 0`. Already-current is not counted in the run document and is not reported. 8 `prediction_run_manifest` rows for the 8 `complete` runs.
- Open: the 2 failed items (one run, 2 of 2) and the `api_error` run are undiagnosed.

## Offline tests, real Worker code

On `main` `6f4d8fab`, exit 0 each: `prediction-aux-d1`, `prediction-aux-closed`, `prediction-aux-worker`, `prediction-aux-import`, `prediction-aux-export-convert`, `get-write-audit`. They cover: `d1` writes nothing of the families to R2 (`prediction-aux-worker` section 2); an unavailable authority fails closed with no R2 fallback (4); deferred start in one guarded batch (5); outbox fault matrix and recovery superseding (6); a stale holder cannot write the stage (7); pure reads (8); terminal and outbox atomicity, exact stage drops, manifest integrity (9); a late completion of a recovered predecessor is refused with no duplicate Event; lease, epoch and token fences (`prediction-aux-d1`); the `closed` gate and late-PUT detection (`prediction-aux-closed`); and that audited GET routes write nothing (`get-write-audit`). No failure was simulated in production.

## Performance (natural runs, descriptive and non-comparable)

Telemetry `prediction_step_timing`: filter `$metadata.service eq iptv`, needle `prediction_step_timing`, 3-hour windows, limit 2000, none capped. Percentile: the sorted value at index `floor(p * n)`, so for n = 16 the p95 is the maximum. "Current" is 2026-11-28T18:58Z to 22:23Z (179 lines); the R2 reference is 24 Nov 06:00-07:36 UTC (marker `r2`, S5, before the Task stop; `batch_start` n 10, `batch_manifest` n 7).

| Step | Current n | wall p50 / p95 (ms) | R2 / D1 calls p50 | D1 rows read / written p50 | R2 reference |
| --- | --- | --- | --- | --- | --- |
| `batch_start` | 9 | 42,568 / 68,559 | 30 / 196 | 242,803 / 60 | n 10: 45,589 / 67,351; 62 / 201; 237,476 / 46 |
| `batch_manifest` | 87 (32 HTTP 409) | 682 / 1,205 | 0 / 5 | 1,285 / 0 | n 7: 680 / 831; 2 / 4; 947 / 0 |
| `batch_hold` | 16 | 3,443 / 6,877 | 3 / 19 | 2,220 / 13 | none |
| `batch_heartbeat` | 42 | 9,736 / 20,593 | 15 / 21 | 3,872 / 17 | none |
| `batch_submit` | 16 | 35,074 / 88,584 | 41 / 72 | 51,006 / 109 | 23 Nov before the stop: 41,746 / 59,684 (older prompt) |
| `batch_complete` | 9 | 29,260 / 40,273 | 66 / 131 | 116,709 / 77 | 23 Nov: 49,020 / 84,293 (older prompt) |

R2 bytes p50: `batch_submit` and `batch_complete` about 1.82 MB, `batch_start` about 73 kB (reference 121 kB), `batch_hold` about 19 kB.

- **Start.** About half the R2 calls (30 against 62) and the same D1 calls (196 against 201) as the reference; wall p50 42.6 s against 45.6 s on samples of 9 and 10. This agrees with the aux families having left R2 without a visible start-latency cost; it is not a causal effect of D1.
- **Submit p95 (88.6 s against 59.7 s).** The 16 current values are 16.3, 24.7, 28.3, 28.7, 28.9, 29.7, 29.8, 33.6, 35.1, 35.8, 37.9, 38.1, 42.4, 43.1, 54.9 and 88.6 s: the p95 is a single observation, the next highest is 54.9 s. The reference is from 23 Nov with an older prompt and other Worker versions. No regression and no causal effect is claimed, and the outlier is not explained.
- **Start preparation and accept-to-ready.** `prediction_start_prepared` (the sanitised telemetry of the deferred start, [ADR 0193](../../adr/0193-deferred-batch-start-with-server-issued-key.md): `prepareMs`, `claimRenewals`, `phase`, `code`) has 2 lines on 21 Nov (22:00-23:00 UTC) and none from then to 22:23Z on 28 Nov (12-hour scans from 21 Nov 22:30Z to 28 Nov, then 6-hour scans on 28 Nov). The current Task starts return the manifest envelope in the synchronous `batch_start` response, so deferred receipts and `prepareMs` do not exist for this cohort and accept-to-ready is not defined for it. Receipt and attempt records are not read, since a synchronous start writes none.
- **Claim and lease headroom (descriptive).** `START_CLAIM_TTL_MS` is 180,000 ms and the runner lease 720,000 ms. The longest `batch_start` is 68,559 ms (38% of the claim TTL, 9.5% of the lease) and the longest `batch_submit` 88,584 ms. The TTLs were not changed.
- **Starts are not classified.** `batch_start` lines carry no run id, so owned and skipped starts cannot be separated in telemetry; skipped attempts are counted from the outbox instead.
- **Films per hour and outcomes, observed cohort.** Run documents created from 2026-11-28T18:00Z: 8 `complete`, 1 `partial`, 1 open (censored), 0 `interrupted`; the first terminal run completed 19:03:25Z and the last 21:35:30Z, the first run created at about 18:58Z, a wall window of 2.62 h to the last terminal completion. Films: the 8 `complete` runs selected 34 films, 32 created, 0 recalculated, 2 failed; the `partial` run selected 5 and processed none. Created per hour: 32 / 2.62 h = 12.2. Skipped attempts: 0 `skipped` outbox rows with `at >= 18:58Z` (75 since 25 Nov, all earlier). One afternoon, not comparable with a pre-cutover films-per-hour figure, which this pass does not have.
- **Manifest 409.** The 35 non-200 `batch_manifest` lines since 24 Nov 09:08 UTC are all HTTP 409 (1 on 25 Nov, 1 on 27 Nov, 33 on 28 Nov). The manifest read answers 409 for `manifest_pending` and for `manifest_unavailable`; the telemetry holds the status only, so this is a status classification, not a reason-code classification, and the split is not complete. One `batch_start` line has status 0 on 25 Nov 08:44 UTC.
- **Worker versions.** Nine Worker version ids appear in the 179 lines (a run can span several, each request records its own). In first-seen order, line count and UTC span: `5f99a907` 3 (18:58-19:01), `69624977` 2 (19:03), `cdf48d5a` 27 (19:20-19:40), `020d3e6e` 18 (19:59-20:06), `e42e27ea` 71 (20:36-21:04), `7b44e2c7` 1 (21:05), `1747e615` 13 (21:14-21:15), `ce5a789f` 39 (21:19-21:52), `b45cb1ec` 5 (21:52-21:54). Nine versions in under three hours is a confounder for every timing above.
- **Prompt, mode, batch, TTL.** From the run documents: `manifestSize` 5 (2 for two runs), `batchSize` 5, one batch per run. The Task prompt text, model and mode live in the Task registry, which this pass did not read.
- **Not measured, with the reason:** storage cost per successful prediction on Workers Paid (no billing readback); D1 bytes (rows only); `recalculated` and already-current (0 and not counted); a quality indicator (no actual ratings for the 32 films, no MAE).

## Readiness for the owner

Not ready for the owner's functional and performance acceptance. Blockers with their triggers:

1. Journal-side Events parity, the imported 851-row parity and the Results routes: the owner's Access sign-in in the running login (or a coordinator's authenticated session), then the GETs above on a re-pinned cohort.
2. Per-film content digest of the immutable bodies against the submitted content: needs an audited read of the bodies.
3. A comparable performance cohort with interrupted and skipped cohorts separate, a billing readback and a quality indicator.
4. Stage drain after run `6bb6a77d` terminates or is recovered; diagnosis of that run's silence after 21:54Z, of the 2 failed items, the `api_error` run and the 409 reasons, which belong to the coordinator. No defect in the auxiliary state was found in this pass.

Retirement of the legacy R2 paths, the frozen objects, the R2 credential and the private captures stay separate owner gates; this record implies no acceptance.
