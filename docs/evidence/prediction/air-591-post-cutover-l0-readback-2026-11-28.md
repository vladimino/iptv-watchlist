# AIR-591 post-cutover L0 readback of the Predictions auxiliary state (28 Nov 2026)

Scope: owner-authorised L0 pass (read-only) on the card [AIR-591](https://trello.com/c/4QzVYakE). Sources: Worker `iptv` telemetry through the Cloudflare API connector (`dry: true`, `POST .../workers/observability/telemetry/query`, a read query) and `SELECT`-only statements on D1 `iptv` through the Cloudflare API. Read at about 21:20 UTC on 28 Nov 2026 (22:20 Madrid). No Task, run, flag, lease, R2 or D1 write, no Access login and no HTTP route was used. Film ids, run bodies and tokens are not recorded here.

## Authority marker and auxiliary tables

| Check | Result |
| --- | --- |
| `prediction_aux_authority` | one row: `mode=d1`, `generation=2`, `activated_at=2026-11-24T08:22:18.521Z` (unchanged since the cutover) |
| `prediction_event_outbox` by state | `delivered` 933; no `pending`, no `quarantined` row |
| `prediction_batch_stage` | 0 rows (no held item left behind) |
| Log events matching `prediction_aux` (24 Nov 09:08 UTC to 28 Nov 21:20 UTC, 6-hour windows, limit 500, none capped) | 0 |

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

Not shown by this pass: why 24-27 Nov never reached research (the AIR-588 scope and fix are its own record), per-film counts of processed, created and updated, and the quality of the predictions.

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

## Reader parity

Events and Results reader parity is **not** checked in this pass: it needs an Access-protected read of routes that are not proven side-effect free (`GET /api/events`), and the read-side-effect baseline is not changed by this record. What this pass does show is availability on the D1 branch: 933 outbox rows delivered, none pending or quarantined, and the stage empty. That is not semantic parity with the Events journal.

## Acceptance criteria after this pass

| Criterion | Status |
| --- | --- |
| Marker `d1`, generation 2, no pending or quarantined outbox rows, no `prediction_aux_*` log event since 24 Nov | Observed (this page) |
| Natural production runs on D1 with durable commit | Started: 6 `complete` runs since 18:58 UTC on 28 Nov; earlier days only `interrupted` |
| Events exactly-once semantics and Results/Events parity | Open (needs a verified read-only route and an approved read) |
| Performance comparison against the R2 baseline | Open: comparable cohort has about 2 hours; confounders listed above |
| Legacy aux R2 retirement PR | Not started: waits for the owner's acceptance of functional and performance acceptance |
| R2 read-only credential revocation, disposition of the private captures and frozen R2 objects | Open, owner actions, unchanged |

Next step by the card: accumulate natural runs; repeat this readback for a larger clean cohort and add the missing measures; the owner decides the Events/Results parity route.
