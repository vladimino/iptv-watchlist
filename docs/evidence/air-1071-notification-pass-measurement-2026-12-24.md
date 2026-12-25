# AIR-1071: cost and expected volume of one Notification Center pass, 24 December 2026

[AIR-1071](https://trello.com/c/fs3F1Umi), stage 3 of [ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md). Code: `main` at `ba18b5baf` (the step of AIR-1070). `NOTIFICATIONS` was read as absent (effective `off`) at 13:33 UTC. This is a measurement, not an activation and not a production acceptance. Times are UTC.

## Method

- **Cost:** offline. `scripts/notification-pass-workerd.mjs` builds synthetic data on the real migration chain at production size and runs the built bundle's own reconciling step in local workerd (wrangler 4.152.0, Node 22.24.0, `wrangler dev --local`, fresh local D1). Each scenario is a fresh process; baseline ran twice, the others three times.
- **Fixture:** 16,047 Films (plus 400 reserved), 18,322 trusted external ids, 2,275 identity ledger rows, 3,970 Personal facts, 395 Watchlist entries, 5,970 prediction pointers, 50 generations with 626,888 show rows; the pinned run has 19,288 rows of 7,431 Films, of which 15,157 rows of 6,564 Films are in the guide window (ten days). The sizes follow read-only production aggregates of the same day. The data is synthetic: no redirects, no unattached rows, uniform text lengths.
- **Production:** `SELECT` statements only, against D1 `iptv`, aggregate results only. No write, producer run, sync or flag change. The queries themselves read about 2.0 million rows.

## Cost of one pass (local)

| Scenario | Wall, s | CPU, s | D1 statements (calls in batches) | Rows read | Rows written |
| --- | --- | --- | --- | --- | --- |
| Baseline (empty tables, 6,564 episodes) | 1.6–1.8 | 1.2–1.6 | 26 (2 batches) | 302,344 | 13,129 |
| Quiet hour (same generation) | 1.4–1.7 | 0.8–1.6 | 23 (1 batch) | 302,345 | 1 |
| New publication (400 new Films, 100 finds) | 1.5–1.9 | 1.0–1.5 | 337 (6 batches) | 326,276 | 1,401 |

CPU is the non-idle time of a 1 ms sampling profile of the Worker isolate; D1 runs outside it. Rows come from the local D1 `meta`; production figures will differ with data shape and are **not measured**.

At one pass an hour this is about 7.3 million rows read a day. The written rows are dominated by the baseline (once) and by publications.

### Memory

| Scenario | Fresh isolate used, MiB | Highest sampled used, MiB | Highest sampled committed, MiB |
| --- | --- | --- | --- |
| Baseline (cold isolate) | 17.6 | 37.9–45.9 | 66.9–68.2 |
| Quiet hour (after an unmeasured baseline pass) | 36.5–44.1 | 55.9–57.7 | 116–118 |
| New publication (after an unmeasured baseline pass) | 36.5–36.7 | 69.2–70.4 | 118–122 |

The inspector answers only between isolate turns (2–3 samples a pass), so these are **floors**. The warm figures include uncollected garbage of the previous pass, and local workerd enforces no memory limit.

As a bound on the live set, the same step ran in plain Node under `--max-old-space-size` (with `--max-semi-space-size=1`, the D1 stand-in of the tests, fixture from `--fixture-out`; an ad hoc run with no committed harness): importing the modules alone fits in 8 MiB; the baseline pass fails at 30 MiB and passes at 32 MiB, and so does the publication pass (fails at 28). One pass therefore needs on the order of 25 MiB of old space above the code. This is not isolate accounting.

### Against the limits

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), read 24 December: 128 MB per isolate, shared by all requests of the isolate; a Cron Trigger with an interval of an hour or more may use 15 minutes of CPU (this Worker configures `cpu_ms` 120,000). CPU is far below either.
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/): a `db.batch()` counts as one query against the per-invocation query limit, so the statement count of a large pass does not approach it.
- **Sharing the isolate.** The pass starts on the hourly tick beside the Discovery reconcile, EPG ensure, Monitor, Prediction ordering and the mark clean-up, and may share the isolate with user reads. That combination was **not measured**. A memory margin is **not established**: the used-heap figures are floors from two or three samples and committed memory was sampled at up to 122 MiB against 128 MB. Page reads have been measured at up to 125 MiB accounted ([AIR-764](film-person/air-764-peak-memory-workerd-2026-12-19.md)), so a pass that coincides with such a peak, adding tens of MiB for about two seconds, could exceed 128 MB. Activation (AIR-1074) should read the hourly invocation's outcomes for `exceededMemory`.
- The window reader refuses above 40,000 rows (`window_truncated`); the window held 15,157.

## Expected volume

Production, read about 13:35 UTC: pinned run of 23 December, marked replayed; rows with a start from `now − 72 h`, grouped by attached Film. Predictions by the legacy authority's rule (the step's own).

| Figure | Films |
| --- | --- |
| In the window | 6,564 |
| With a prediction | 3,605 |
| With personal evidence (watched, rating or viewing) | 1,264 |
| In the Watchlist | 292 |
| Unwatched and not in the Watchlist | 5,081 |
| Would qualify for `find`: rating ≥ 4.5 | 8 |
| Would qualify for `find`: 4.0 to 4.5, confidence `high` | 50 |
| **Would qualify for `find` in total** | **58** |
| 4.0 to 4.5, confidence `medium` (do not qualify) | 102 |
| Active «Особо жду» with a show in the window (of 4 bells) | 1 |

In the whole prediction store 212 pointers are at ≥ 4.5 and 481 qualify. The ADR's figure of the same day (4 eligible) was read at 734 predictions; coverage has grown since, so the number is not stable.

**At activation: no notification.** The baseline records every Film with a known show as silent, so the 58 and the 1 are not announced.

**Afterwards** `find` and `anticipated` come from new episodes (and late facts on them). Films first seen in a published generation, 17 to 23 December: 2,839 (about 400 a day), of which 11 qualify for `find` today, about **1.6 a day**. Read it as an order of magnitude:

- History with attached Films starts on 8 December, so many "first seen" Films are only first *known*; the rate should fall as history grows.
- A return after 14 covered days cannot be counted yet (three replayed generations).
- A prediction that arrives later for a Film in an open episode adds a `find` that this count misses, or counts early.

`anticipated` is bounded by the owner's bells (4 today): far below one a day.

## Review notes

### A failed write batch and large passes

Now covered by `tests/notification-reconciler.mjs`: 2,100 Films (inserts, then updates, in two statements of one batch); 50 new finds as 150 statements in batches of 90 and 60; the second batch fails. The pass answers `failed`, `last_success_at` does not move, every Film of the first batch has its episode, notification and reason, no Film of the second has any; the next pass writes the remaining 20 and repeats nothing. No behaviour changed.

### A late attachment after a silent rebaseline (§4 and §5): accepted

ADR 0291 §5 says appearances during a pause are not announced by the bell or as finds. The rebaseline silences only Films with a known show at that moment. A Film that was unattached then, and is attached later in a generation published during the pause, gets its first episode with `episode_at` = that publication. The enabled floor of §4 is the *baseline* time and the setting's `enabled_at`, not the rebaseline, so the episode is not silent and can notify. Reproduced offline on 24 December by an ad hoc run, not a committed test (pause, rebaseline, then an attachment: one `find`). The first baseline has no such case, because that generation was published before `baseline_at`.

It needs all of: a pause over 48 hours, a Film unattached or stale at the rebaseline with no stored history, a later attachment before the next publication, and a qualifying reason.

| Option | Effect | Cost |
| --- | --- | --- |
| **A. Accept and record it (chosen)** | Same class as the accepted launch leak of §5; at most a few notifications after an outage | None |
| B. Store the last rebaseline time and make it part of the enabled floor | Closes the case | One additive column (migration number, apply) and an ADR amendment |
| C. Move `baseline_at` to the rebaseline time | Closes the case without a schema change | Changes what `baseline_at` means, and removes §5's allowance for a Film with no show at the rebaseline to collect reasons when it returns within the same episode; ADR amendment |

The Product Owner chose A on 24 December 2026: the case is accepted and the behaviour stays unchanged.

## Reproduce

```bash
npm ci && npm run build
node scripts/notification-pass-workerd.mjs --scenario baseline      # also: repeat, publication, person
node scripts/notification-pass-workerd.mjs --fixture-out /tmp/fx.sqlite
```

## The subscribe step, 25 December 2026 (AIR-1136)

Local workerd, the same synthetic data, after a completed baseline: one Person with 30 credited window Films (`--scenario person`). This is the step `POST /api/person-subscriptions` runs in `ctx.waitUntil`.

| Wall | CPU (profile) | D1 statements | Rows read | Rows written | Sampled heap |
| --- | --- | --- | --- | --- | --- |
| 0.63 s | 0.42 s | 83 | 167,722 | 144 | 62.6 MiB (fresh isolate 48.9 MiB) |

It reads the whole guide window for one Person. Several subscriptions pressed in quick succession run such steps concurrently in the same or separate isolates; that was not measured. A step that fails is repeated by the hourly pass. These are local figures, not production.

## Not established

Production wall, CPU, memory and row counts of the pass; the memory of the whole hourly invocation; the real daily volume. All need the activation of AIR-1074 and its readback.
