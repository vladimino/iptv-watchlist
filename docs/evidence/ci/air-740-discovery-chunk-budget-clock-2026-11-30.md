# AIR-740: discovery chunk budget case 26 on a virtual clock (30 Nov 2026)

**Captured:** 2026-11-30 UTC. **Method:** `tests/discovery-chunk-budget.mjs`, local sqlite, no Worker, R2, D1, Cloudflare or production call. The failing job was [run 46336295692, shard job 141577290381](https://github.com/vladimino/iptv-watchlist/actions/runs/46336295692/job/141577290381), case 26, `slow writes, 2.8 s per batch, 50 ms reads`, `totalMs` 33853 then 40299. That pull request has since merged. This run did not find another open pull request failing on the same assertion, so there was no shared-incident note to post. The review on PR 1189 (HEAD `bf95a0aa`) is answered below; the numbers are from the follow-up.

## What the hybrid clock was doing

`Date.now` inside the resolver was `realNow() + offset`, and `new Date()` was the real clock. Every modelled hop therefore added the runner's own elapsed time. Case 26's `before.totalMs + 250` compared two runs that each included a different amount of that time.

`new Date()` and `Date.now()` now share one virtual clock: a fixed origin plus `offset`. A real `setTimeout` no longer contributes to a measured field.

## Case 26 on that clock

Same fixture as before (288 verified observations and 30 unresolved candidates). Page 40 against `REPLAY_PAGE` (96).

| Modelled D1 | Page | Budget | TMDB started / checked | Replay ms | Rows restored | Hop ms |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| 50 ms per round trip | 40 | 40 s | 16 / 8 | 3 400 | 288 | 14 250 |
| 50 ms per round trip | 96 | 40 s | 16 / 8 | 1 650 | 288 | 12 500 |
| 100 ms per round trip | 40 | 40 s | 16 / 8 | 6 800 | 288 | 28 500 |
| 100 ms per round trip | 96 | 40 s | 16 / 8 | 3 300 | 288 | 25 000 |
| 2.8 s per write batch, 50 ms reads | 40 | 40 s | 2 / 1 | 6 150 | 40 | 39 850 |
| 2.8 s per write batch, 50 ms reads | 96 | 40 s | 0 / 0 | 8 950 | 96 | 36 550 |
| 2.8 s per write batch, 50 ms reads | 40 | 300 s | 16 / 8 | 6 150 | 40 | 86 250 |
| 2.8 s per write batch, 50 ms reads | 96 | 300 s | 16 / 8 | 8 950 | 96 | 89 050 |

The 50 ms and 100 ms models keep the AIR-535 claim on one 40 s hop: the wider page does not start fewer TMDB requests or check fewer candidates. The 2.8 s model does not. On one 40 s hop the wider page restores 96 rows and starts no TMDB request, against 40 rows and 2 requests on the page of 40. Both stay inside the replay slice plus one batch and the chunk budget plus one batch. [The AIR-535 record](../discovery/air-535-replay-time-to-availability-2026-11-18.md) required unchanged TMDB progress on that hop (2 / 1 and 38 rows on both pages). This run does not reproduce that equality. It is not treated as an accepted new trade-off, and the production budget was not changed. Disposition of that single-hop claim is open.

What the core file does assert for the 2.8 s model: the same run reaches TMDB anyway. The page of 40 starts it on hop 1 (2 requests, 1 candidate). The page of 96 starts it on hop 4 of at most 6 (4 requests, 2 candidates), on the same virtual origin. One hop with the 300 s Workflow budget starts 16 requests and checks 8 candidates on both pages, and the wider page is not behind.

The nightly scenario `discovery-chunk-budget-replay-page` checks that the wider page's hop is not slower than the page of 40 by more than one in-flight batch. `.github/workflows/nonfunctional-tests.yml` runs `--suite non-functional`, which sets `IPTV_TEST_SUITE` and therefore runs that callback.

## Clock scope and the stored lease

Each of cases 4, 17, 22 (the defer hop and the owner-race hop), 23, 24, 25 and 26 installs the host `Date` for its own origin and removes it in `finally`. The next fixture also removes any leftover override before it writes rows. A multi-hop fixture keeps that origin and only increases `offset`. The second hop after a 30 s defer, the consecutive 36 s late hops, and the two 2.8 s hops of case 17 reuse that origin. The 31-minute replay rest is the same kind of increase, not a rewrite of the stored lap time. Hops that never move `offset` still bind a fresh origin; that origin is the real clock and is not behind the previous hop.

The renewal case writes `expires_at` in `discovery_lease` to 30 s ahead before the chunk. The assertion is that the stored expiry after the chunk is greater than that row, not only that the in-memory deadline was shorter.

## Repeated core runs under parallel load

Three rounds, four processes of `node tests/discovery-chunk-budget.mjs` at once, `IPTV_TEST_SUITE` unset, so the nightly comparison did not run. 30 Nov 2026, 07:24:51–07:25:25 UTC (08:24–08:25 Madrid).

| Round | Wall | Passed |
| --- | ---: | --- |
| 1 | 11 955 ms | 4 / 4 |
| 2 | 11 019 ms | 4 / 4 |
| 3 | 10 657 ms | 4 / 4 |

## Full suite on this checkout

`npm ci --ignore-scripts` (a repo hook path was already set, so the hook install step was skipped), then `npm run test:all` and `npm run build`, 30 Nov 2026. Core: 659 of 659, wall 266.3 s, jobs 6. Non-functional, which runs the nightly callback `discovery-chunk-budget-replay-page`: 39 of 39, wall 249.0 s, jobs 6. `discovery-chunk-budget.mjs` itself was 63.8 s in that nightly run. Build exited 0. `npm run test:all` records the tree for the pre-push hook; that record is local and is not the CI run.

## What this does not claim

No production latency is claimed. The historical AIR-535 table is not rewritten. Whether a single 40 s hop at 2.8 s must keep the same TMDB count is not decided here.
