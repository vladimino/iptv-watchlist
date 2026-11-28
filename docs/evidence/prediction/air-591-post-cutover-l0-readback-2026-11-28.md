# AIR-591 post-cutover L0 readback of the Predictions auxiliary state (28 Nov 2026)

Scope: owner-authorised L0 pass (read-only) on the card [AIR-591](https://trello.com/c/4QzVYakE). Sources: Worker `iptv` telemetry through the Cloudflare API connector (`dry: true`, `POST .../workers/observability/telemetry/query`, a read query) and `SELECT`-only statements on D1 `iptv` through the Cloudflare API. Read at about 21:20 UTC on 28 Nov 2026 (22:20 Madrid). No Task, run, flag, lease, R2 or D1 write, no Access login and no HTTP route was used. Film ids, run bodies and tokens are not recorded here.

## Authority marker and auxiliary tables

| Check | Result |
| --- | --- |
| `prediction_aux_authority` | one row: `mode=d1`, `generation=2`, `activated_at=2026-11-24T08:22:18.521Z` (unchanged since the cutover) |
| `prediction_event_outbox` by state | `delivered` 933; no `pending`, no `quarantined` row |
| `prediction_batch_stage` | 0 rows (no held item left behind) |
| Log events matching `prediction_aux`, window 24 Nov 09:08 UTC to 28 Nov 21:20 UTC only | 0 |

## Natural runs on D1

The four Tasks were re-enabled on 24 Nov 09:07 UTC (10:07 Madrid). `prediction_run` documents by the day of `updated_at`:

| Day (UTC) | `interrupted` | `complete` | `partial` | `running` |
| --- | --- | --- | --- | --- |
| 24 Nov | 23 | 0 | 0 | 0 |
| 25 Nov | 53 | 0 | 0 | 1 |
| 26 Nov | 73 | 0 | 0 | 0 |
| 27 Nov | 63 | 0 | 0 | 0 |
| 28 Nov | 48 | 6 | 1 (`api_error`) | 1 |

Telemetry agrees: from 24 to 27 Nov the `prediction_step_timing` lines carry only `batch_start` and `batch_manifest`, with no `batch_hold`, `batch_submit` or `batch_complete`. The first run with the full sequence (hold, heartbeat, submit, complete) starts at 18:58 UTC on 28 Nov; seven runs with `batch_complete` follow up to 20:58 UTC, one of which (`d240a875`, 20:41) is `partial`/`api_error` with a `batch_complete` only. Per-run steps of the six complete runs: 1-2 `batch_hold`, 1-2 `batch_submit`, 2-6 `batch_heartbeat`, 1 `batch_complete`; each run lasts about 4-8 minutes.

### Committed results of those runs (SELECT-only aggregates)

Source: the `counts` and `stopReason` of each `prediction_run` document with `completedAt >= 2026-11-28T18:00:00` and `status` in (`complete`, `partial`), and `prediction_pointer` rows. Cohort: the seven runs above (one batch each, manifest of 2 or 5 films); no film id is recorded.

| Run (first 8) | Status / stop | Manifest | created | recalculated | failed | pending |
| --- | --- | --- | --- | --- | --- | --- |
| `a5787b97` | complete / `manifest_spent` | 2 | 2 | 0 | 0 | 0 |
| `ddf01683` | complete / `manifest_spent` | 5 | 5 | 0 | 0 | 0 |
| `5354fd9c` | complete / `manifest_spent` | 2 | 0 | 0 | 2 | 0 |
| `6faa552c` | complete / `manifest_spent` | 5 | 5 | 0 | 0 | 0 |
| `d240a875` | partial / `api_error` | 5 | 0 | 0 | 0 | 7,736 (queue remainder) |
| `6661f72a` | complete / `manifest_spent` | 5 | 5 | 0 | 0 | 0 |
| `5908baa8` | complete / `manifest_spent` | 5 | 5 | 0 | 0 | 0 |

Sum of `created` is 22 and equals the 22 `prediction_pointer` rows with `updated_at` from 2026-11-28T18:58:00Z (first 19:02:52Z, last 21:04:45Z); there are 0 pointer rows between 24 Nov 09:08 UTC and 18:58 UTC on 28 Nov. A `complete` status can carry item failures: `5354fd9c` is `complete` with 2 failed of 2 and committed nothing. So the observed state is: 22 predictions created by five successful creation runs out of six `complete` (seven terminal) runs, with a count that agrees with the pointer table; one `complete` run with only failures; one `partial`/`api_error` run with no result. The count agreement is aggregate only, not per-film durable content proof.

Not shown by this pass, and open: that each created pointer is a durable, correct commit of the submitted result (content digest against the submitted body), recalculated and already-current counts on a comparable cohort, recovery, source and manifest reproducibility, exactly-once of the Events, the cause of the failures and of the `api_error`, and prediction quality. The per-run count agreement is an aggregate consistency check, not proof of those.

## Step timing on D1 (wall ms, p50 / p95, per UTC day)

| Step | 25 Nov | 26 Nov | 27 Nov | 28 Nov |
| --- | --- | --- | --- | --- |
| `batch_start` | n 81: 40,266 / 63,127 | n 97: 39,014 / 83,482 | n 102: 35,617 / 61,262 | n 71: 37,647 / 55,355 |
| `batch_manifest` | n 178: 687 / 988 | n 208: 690 / 1,477 | n 235: 819 / 1,508 | n 163: 647 / 912 |

28 Nov only: `batch_hold` n 9: 2,811 / 4,333; `batch_heartbeat` n 25: 8,931 / 11,537; `batch_submit` n 10: 33,614 / 43,076; `batch_complete` n 7: 29,260 / 40,273.

Median calls per `batch_start`: D1 about 197-205 and R2 about 33-49 (25-28 Nov), `batch_manifest` 5 D1 and 0 R2. `batch_start` lines with a non-200 status: 1 on 25 Nov and none after; `batch_manifest` non-200: 1 (25 Nov), 1 (27 Nov), 33 (28 Nov, not classified here).

## Comparison with the R2 baseline, with its limits

The baseline of [AIR-554 evidence](air-554-cutover-2026-11-24.md) is the marker at `r2`, 23 Nov, a different prompt generation (before S5 with the compact envelope and the AIR-588 changes): `batch_start` p50 / p95 about 82 s / 177 s, `batch_submit` 41.7 s / 59.7 s, `batch_complete` 49.0 s / 84.3 s, `batch_manifest` 0.81 s / 1.56 s. The per-start S5 comparison in the AIR-591 card has medians of 62.2 s wall, 201 D1 and 62 R2 calls for pre-cutover starts.

What the numbers allow, and what they do not:

- D1 starts show about 13-28 fewer R2 calls and about the same D1 calls (197-205 against 201); this is consistent with the aux families having left R2.
- `batch_start` p50 of 36-40 s is below both references, but the cohorts differ in prompt, deployed Worker versions (AIR-588 changes), load and in mixing skipped and owned starts. No causal effect of D1 is claimed, in either direction.
- `batch_submit` (33.6 s) and `batch_complete` (29.3 s) p50 on 28 Nov rest on n 10 and n 7 and one afternoon; they are lower than the 23 Nov values, with the same confounders. They are not an acceptance sample.
- Not measured: films per hour, shares of complete / interrupted / skipped on a comparable cohort, storage cost per successful prediction, D1 rows and bytes per step, and `prepare`/`accept-to-ready` against the claim TTL. The first clean cohort exists only since 18:58 UTC today.

## Reader parity: read-only plan

Contracts checked on current `main`: [read side effects](../../reference/api/read-side-effects.md) lists `GET /api/events` and `GET /api/enrichment/{runs, status, history, view, ...}` among the 28 audited exact GET routes that write nothing (ADR 0107, `tests/get-write-audit.mjs`); [events](../../reference/domain/events.md) says `GET /api/events` returns one journal page and writes nothing; the route at `src/worker.js` reads `eventPage(env, cursor)` only. So reader safety is not the obstacle; the only constraint is Cloudflare Access, which needs the owner's one-time sign-in of the session ([cloudflare-access-read skill](../../../.claude/skills/cloudflare-access-read/SKILL.md)). This pass did not sign in and therefore did not read these routes.

Executable plan once the session is signed in (GET only, no cursor beyond paging):

1. Events parity, on one bounded cohort. Take a settled snapshot of D1 `prediction_event_outbox` at a fixed upper cutoff T (a time after the last run is terminal and no row is `pending`, read once), and the cohort of rows whose original event `at` lies in [2026-11-24T09:08:00Z, T], excluding the 851 delivered rows imported at the cutover (08:22 UTC on 24 Nov, [AIR-554 evidence](air-554-cutover-2026-11-24.md)) and any pre-cutover residual; the outbox keeps history indefinitely, so the window, not the table, defines the cohort. Page `GET /api/events` newest first from T back to the window start and keep only prediction events covered by the aux outbox contract (kinds `stop`, `skipped` and the other outbox kinds), by deterministic event identity and journal key, never every journal item of other domains. Forward check: each `delivered` cohort row has exactly one journal item with its journal key and original `at`. Reverse anti-join: each in-scope journal item has a cohort row. Treatment: `superseded` rows have no journal item and are expected; `skipped` attempts and historical starts are counted by kind, not treated as missing; a delivery landing after T is reported as concurrent, not as a mismatch; a duplicate terminal Event per run is a finding. Older imported-history parity (the 851 rows) is a separate check with its own window and limitations, if the owner puts it in scope.
2. `GET /api/enrichment/runs` and `GET /api/enrichment/status`: for the seven runs above the published `created`, `failed` and `pending` equal the document counts in the table, and the last run matches `enrichment_status`.
3. `GET /api/enrichment/view`: the 22 created films appear with the pointer's `predicted_rating`; no read of the frozen R2 families is needed for this.
4. Record the result in a dated evidence file with the query predicates; any difference stays an open finding, not a fix inside the read.

## Reproducibility

- Telemetry: `POST /accounts/{id}/workers/observability/telemetry/query`, `view: events`, `dry: true`, filter `$metadata.service eq iptv`, needle `prediction_step_timing` (3-hour windows, limit 2000, none capped; 1,241 lines, 118 run ids) and `prediction_aux` (6-hour windows, limit 500, none capped), timeframe 2026-11-24T09:08:00Z to 2026-11-28T21:20:00Z. Percentile is the sorted value at `floor(p * n)`. Per-day groups use the UTC day of the event timestamp.
- D1: SELECT statements on `prediction_aux_authority`, `prediction_event_outbox` (group by `state`), `prediction_batch_stage`, `prediction_run` (`document_json` fields named above) and `prediction_pointer`.

## Acceptance criteria after this pass

| Criterion | Status |
| --- | --- |
| Marker `d1`, generation 2, no pending or quarantined outbox rows, no `prediction_aux_*` log event in the window from 24 Nov 09:08 UTC | Observed (this page) |
| Natural production runs on D1 reaching completion | Observed: 6 `complete` runs since 18:58 UTC on 28 Nov (one with only failures), 1 `partial`; earlier days only `interrupted` |
| Durable prediction commit | Partly observed: 22 created equals 22 pointer rows; content digest, recalculated/already-current, recovery, source/manifest reproducibility, exactly-once and quality not demonstrated |
| Events exactly-once semantics and Results/Events parity | Open: the routes are audited read-only; waits only for the owner's Access sign-in, plan above |
| Performance comparison against the R2 baseline | Open: comparable cohort has about 2 hours; confounders listed above |
| Legacy aux R2 retirement PR | Not started: waits for the owner's acceptance of functional and performance acceptance |
| R2 read-only credential revocation, disposition of the private captures and frozen R2 objects | Open, owner actions, unchanged |

Next step by the card: accumulate natural runs; repeat this readback for a larger clean cohort and add the missing measures. The parity routes are selected (read-only GETs above); what is needed is the owner's Access sign-in for the session, not a route choice. This record implies no owner acceptance and no retirement authorization.
