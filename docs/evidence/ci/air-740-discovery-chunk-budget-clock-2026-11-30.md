# AIR-740: discovery chunk budget case 26 on a virtual clock (30 Nov 2026)

**Captured:** 2026-11-30 UTC. **Method:** `tests/discovery-chunk-budget.mjs` with `IPTV_TEST_SUITE=non-functional`, local sqlite, no Worker, R2, D1, Cloudflare or production call. The failing job was [run 46336295692, shard job 141577290381](https://github.com/vladimino/iptv-watchlist/actions/runs/46336295692/job/141577290381), case 26, `slow writes, 2.8 s per batch, 50 ms reads`, `totalMs` 33853 then 40299. That pull request has since merged. This run did not find another open pull request failing on the same assertion, so there was no shared-incident note to post.

## What the hybrid clock was doing

`Date.now` inside the resolver was `realNow() + offset`, and `new Date()` was the real clock. Every modelled hop therefore added the runner's own elapsed time. Case 26's `before.totalMs + 250` compared two runs that each included a different amount of that time. The wider page also does more assignment work, so the two runs are not the same length even when the clock is virtual.

`new Date()` and `Date.now()` now share one virtual clock: a fixed origin plus `offset`. The host `Date` used by `DiscoveryAuthority` is the same clock and is restored when the file finishes and after each long-budget case. A real `setTimeout` no longer contributes to a measured field.

## Case 26 on that clock

Same fixture as before (288 verified observations and 30 unresolved candidates). Page 40 against `REPLAY_PAGE` (96). Three modelled D1 costs. One run:

| Modelled D1 | Page | TMDB started / checked | Replay ms | Rows restored | Hop ms |
| --- | ---: | --- | ---: | ---: | ---: |
| 50 ms per round trip | 40 | 16 / 8 | 3 400 | 288 | 14 250 |
| 50 ms per round trip | 96 | 16 / 8 | 1 650 | 288 | 12 500 |
| 100 ms per round trip | 40 | 16 / 8 | 6 800 | 288 | 28 500 |
| 100 ms per round trip | 96 | 16 / 8 | 3 300 | 288 | 25 000 |
| 2.8 s per write batch, 50 ms reads | 40 | 2 / 1 | 6 150 | 40 | 39 850 |
| 2.8 s per write batch, 50 ms reads | 96 | 0 / 0 | 8 950 | 96 | 36 550 |

The 2.8 s row is the one the hybrid clock could not keep still. On the virtual clock the wider page restores more rows (96 against 40) and therefore starts no TMDB request. That is the replay slice doing what it is for: the extra assignments fit inside the slice plus one in-flight batch (`8950 <= 10000 + 2800`), and the hop stays inside the 40 s budget plus one in-flight batch (`36550 <= 40000 + 2800`). The hop is shorter than the page of 40, not longer. The old `+ 250` comparison does not hold for replay time, because the wider page did more work. It is not a runtime defect and the production budget was not changed.

Core keeps the slice bound, the budget-plus-one-batch bound, the row count, and the rule that fewer TMDB requests are allowed only when more rows were restored. The nightly scenario `discovery-chunk-budget-replay-page` checks that the wider page's hop is not slower than the page of 40 by more than one in-flight batch. The workflow `.github/workflows/nonfunctional-tests.yml` runs `--suite non-functional`, which sets `IPTV_TEST_SUITE` and therefore runs that callback. Repeating the file is deterministic: the same commands passed again, including `node tests/test-classification.mjs` and `node tests/run-tests-runner.mjs`.

## What this does not claim

The historical table in [the AIR-535 record](../discovery/air-535-replay-time-to-availability-2026-11-18.md) showed both pages starting 2 TMDB requests and restoring 38 rows at 2.8 s. That equality needed the runner time inside the slice. It is not reproduced here, and this file does not rewrite that record. No production latency is claimed.
