# AIR-591 functional and performance readback of the Predictions auxiliary state, second slice (28 Nov 2026)

Scope: the L0 and offline slice of the [AIR-591](https://trello.com/c/4QzVYakE) handoff of 28 Nov 2026. Sources: Worker `iptv` telemetry through the Cloudflare API connector (`dry: true`), `SELECT`-only statements on D1 `iptv`, and offline test runs on `main` at `6f4d8fab`. It follows the [first L0 readback](air-591-post-cutover-l0-readback-2026-11-28.md) and compares with the [R2 baseline](air-554-cutover-2026-11-24.md). No Task, run, flag, lease, R2 or D1 write, no Access login, no GET of a Worker route. Film ids, bodies and tokens are not recorded.

**Pin.** Read at T = 2026-11-28T22:06:44Z (23:06 Madrid) for D1; telemetry to 22:10Z. A run that was `running` at T (`6bb6a77d`, created 21:43:36Z, 4 of 5 films submitted) is outside the terminal cohort and reported separately. The earlier 22-pointer sample is not reused.

## Verdict by criterion

| Criterion | Result |
| --- | --- |
| Marker, stage, outbox, auxiliary errors | PASS at T (below), with one stage row owned by the run in progress |
| Natural runs on D1 and durable result per film | PASS for the bounded cohort (aggregate and per-film identity join); content digest of the immutable bodies not compared: OPEN |
| Source and manifest readback, recovery reproducibility | PARTIAL: counts observed, offline tests PASS; production digest readback and recovery on a real incident OPEN |
| Events exactly-once, bounded cohort | PARTIAL: D1 side PASS (no duplicate journal key, one terminal event per terminal run); journal side OPEN, needs Access |
| Imported history (851 rows) parity | OPEN, needs Access; D1 side reconciles to 851 |
| Results routes (`/api/enrichment/runs`, `/status`, `/view`) against D1 counts | OPEN, needs Access |
| Performance against the baseline | OPEN with a measured, confounded comparison; not a verdict |
| Quality and research indicators | OPEN: no actual ratings for the cohort, no MAE claimed |
| Legacy retirement, frozen objects, credential, private captures | Not started, owner-gated |

**Blocker.** This session has no Access token and `cloudflared` is not installed. The Access sign-in needs the owner's one-time login for the session ([cloudflare-access-read skill](../../../.claude/skills/cloudflare-access-read/SKILL.md)); nothing was changed or bypassed. The audited GET plan of the first report stands unchanged; the D1 side of it is executed here.

## Authority, stage, outbox (T)

| Check | Result |
| --- | --- |
| `prediction_aux_authority` | `mode=d1`, `generation=2`, `activated_at=2026-11-24T08:22:18.521Z` |
| `prediction_event_outbox` | 935 rows, all `delivered`; 0 `pending`, 0 `quarantined` (T) |
| `prediction_batch_stage` | 1 row, the held item of run `6bb6a77d` in progress (it was 0 at the first readback) |
| `prediction_aux_cas` | 1 row |
| `prediction_run_source_head` / `prediction_run_manifest` | 1,105 / 833 |
| Log events matching `prediction_aux`, window 24 Nov 09:08 UTC to 28 Nov 21:20 UTC | 0 (first readback, same predicate); not re-run to T |

Stage drain is proven only partly: the stage was empty at the first readback (about 21:20Z, no run open) and holds one row at T while a run is open; the drain after that run terminates is not yet read.

## Events, D1 side of the bounded cohort

Cohort by original `at`; "imported or pre-cutover" is `at < 2026-11-24T08:22:18.521Z`.

| Cohort | kind | delivered | distinct `event_id` | compacted payloads |
| --- | --- | --- | --- | --- |
| imported or pre-cutover | `start` | 207 | 207 | 199 |
| imported or pre-cutover | `stop` | 562 | 562 | 49 |
| imported or pre-cutover | `skipped` | 82 | 82 | 0 |
| post-cutover (`at` 2026-11-25T06:27:31Z to 2026-11-28T21:35:30Z) | `stop` | 9 | 9 | 0 |
| post-cutover | `skipped` | 75 | 75 | 0 |

- The imported cohort is 207 + 562 + 82 = 851, the number recorded at the cutover. Rows after T are not part of it.
- No `journal_key` occurs twice (0 groups); no row lacks a key.
- Terminal `stop` events since 24 Nov 09:08 UTC: 9 runs, 9 events, no run with two (0 multi). The 9 are the 8 `complete` and 1 `partial` run; the interrupted runs (260 `interrupted` documents between 24 Nov and the first readback, by `updated_at` day) emit none, as the recovery contract says.
- Not done: the forward check against `GET /api/events` and the reverse anti-join (journal items with no outbox row) need the Access sign-in. Superseded rows: none in the table (no `superseded` state is present). Historical starts: 207 imported, none after cutover, consistent with the deferred-start contract.

## Results, D1 side

Runs with `completedAt >= 2026-11-28T18:00:00Z` (cohort end: T):

| Status / stop | Runs | created | recalculated | failed |
| --- | --- | --- | --- | --- |
| `complete` / `manifest_spent` | 8 | 32 | 0 | 2 |
| `partial` / `api_error` | 1 | 0 | 0 | 0 (pending was the queue remainder) |

- Per-film join: the run documents list 34 results, 32 `created` and 2 `failed`. All 32 `created` film ids have a `prediction_pointer` row, all 32 with `updated_at` at or after the run's `createdAt` and a 64-hex `content_sha256`. This is a per-film identity join, not a comparison of the immutable bodies with their digests.
- `prediction_pointer` rows with `updated_at >= 2026-11-28T18:58:00Z`: 36, each with a distinct `r2_key` and a digest. The 4 beyond the 32 were written between 21:50:52Z and 21:53:17Z, within the open run `6bb6a77d` (4 submitted, 4 results); they are not attributed to a terminal run. Between 24 Nov 09:08 UTC and 18:58 UTC on 28 Nov there were 0 pointer rows.
- `prediction_lineage` rows replaced since 18:58Z: 0, consistent with `recalculated = 0` (no replacement happened). Already-current is not a counted state in the run document and is not reported.
- `prediction_run_manifest`: 8 rows for the 8 `complete` runs.
- Open: the two `failed` items (one run with 2 of 2 failed) are not diagnosed; `api_error` of `d240a875` is not diagnosed; `/api/enrichment/runs`, `/status`, `/view` not read.

## Offline tests, real Worker code

Run on `main` `6f4d8fab` (`node tests/<name>.mjs`, exit 0 for each): `prediction-aux-d1`, `prediction-aux-closed`, `prediction-aux-worker`, `prediction-aux-import`, `prediction-aux-export-convert`, `get-write-audit`.

What they cover by section: marker `d1` writes nothing of the families to R2 (`prediction-aux-worker` 2); an unavailable authority fails closed with no R2 fallback or write (4); deferred start writes manifest rows and readiness in one guarded batch (5); outbox fault matrix: lost acknowledgement, concurrent identity, bounded drain to quarantine, recovery supersedes (6, `prediction-aux-d1`); a stale holder cannot write the stage (7); reads are pure (8); terminal and outbox atomicity, exact stage drops, manifest integrity (9); late completion of a recovered predecessor is refused and emits no duplicate terminal Event; lease/epoch/token fences (`prediction-aux-d1`); `closed` admission gate and a late PUT detection (`prediction-aux-closed`); and the audited GET routes write nothing (`get-write-audit`). Failures were not simulated in production.

## Performance (natural runs only)

Telemetry `prediction_step_timing`, wall ms, p50 / p95, with calls p50 per step. "Current" is 2026-11-28T18:58Z to 22:10Z (179 lines, the full cycle only present here); "R2 reference" is 24 Nov 06:00-07:36 UTC (`batch_start` n 10, `batch_manifest` n 7), marker `r2`, S5, before the Task stop.

| Step | Current n | p50 / p95 | R2 / D1 calls p50 | D1 rows read / written p50 | R2 reference |
| --- | --- | --- | --- | --- | --- |
| `batch_start` | 9 | 42,568 / 68,559 | 30 / 196 | 242,803 / 60 | n 10: 45,589 / 67,351; 62 / 201; 237,476 / 46 |
| `batch_manifest` | 87 (32 with HTTP 409) | 682 / 1,205 | 0 / 5 | 1,285 / 0 | n 7: 680 / 831; 2 / 4; 947 / 0 |
| `batch_hold` | 16 | 3,443 / 6,877 | 3 / 19 | 2,220 / 13 | none |
| `batch_heartbeat` | 42 | 9,736 / 20,593 | 15 / 21 | 3,872 / 17 | none |
| `batch_submit` | 16 | 35,074 / 88,584 | 41 / 72 | 51,006 / 109 | 23 Nov before the Task stop: 41,746 / 59,684 (different prompt) |
| `batch_complete` | 9 | 29,260 / 40,273 | 66 / 131 | 116,709 / 77 | 23 Nov: 49,020 / 84,293 (different prompt) |

R2 bytes p50 per step: `batch_submit` and `batch_complete` about 1.82 MB, `batch_start` about 73 kB (reference 121 kB), `batch_hold` about 19 kB.

- What it supports: a `batch_start` has about half the R2 calls (30 against 62) and the same D1 calls (196 against 201) as the pre-cutover reference, and a similar wall time (p50 42.6 s against 45.6 s; the samples are 9 and 10). That agrees with the aux families having left R2 without a visible latency cost; it is not a causal effect of D1.
- `batch_manifest` non-200: all are HTTP 409. Since 24 Nov 09:08 UTC there are 35: 1 on 25 Nov, 1 on 27 Nov, 33 on 28 Nov, 32 of them in the current cohort. The Worker answers 409 with `manifest_pending` while the manifest is being prepared and `manifest_unavailable` otherwise (`src/enrichment.js`); telemetry carries only the status, so the two are not separated here. One `batch_start` with status 0 on 25 Nov 08:44 UTC.
- Incident, skipped attempts, EPG/catalog-hold and recovery cohorts are not separated: the cohort is one afternoon of natural runs, with nine distinct Worker version ids in the current cohort's lines (ids not recorded). Prompt, Task mode, AIR-588 changes and load are confounders.
- Not measured, and the reason: films/hour and complete/interrupted/skipped shares on a comparable cohort (the first completing cohort is about 3 hours old); `accept-to-ready` and headroom to the claim TTL (not a field of `prediction_step_timing`); storage cost per successful prediction on Workers Paid (no billing readback); D1 bytes (rows only); `recalculated` and already-current (0 and not counted).

## Readiness for the owner

Not ready for the owner's functional and performance acceptance. Concrete blockers, each with its trigger:

1. Events and Results route parity, and the imported 851-row parity: the owner's Access sign-in, then the GET-only plan of the first report on a re-pinned cohort.
2. Per-film content digest comparison of the immutable prediction bodies: needs an audited read of the bodies; not available to this pass.
3. A comparable performance cohort (hours to days of natural runs, with the interrupted and skipped cohorts separate), plus a quality indicator and a billing readback.
4. Diagnosis of the 2 failed items, the `api_error` run and the 409 split belongs to the coordinator; no defect in the auxiliary state was found in this pass.

Retirement of the legacy R2 paths, the frozen objects, the R2 credential and the private captures remain separate owner gates; this record implies no acceptance.
