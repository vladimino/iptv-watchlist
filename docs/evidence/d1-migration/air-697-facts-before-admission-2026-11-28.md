# AIR-697: facts of the new snapshot are applied before the admission step

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline code evidence (no production read or write was made for this report).

## Defect (root cause confirmed by code and a failing test, not by runtime telemetry)

In the Watchlist phase of a Letterboxd Sync slot the order was: drain earlier effects, scan, `commitScan`, **`admitNew`**, and only later (after the Watchlist phase outcome and its time were recorded on the slot; the Event itself is written by the slot close outbox) `afterRecorded` -> `drainEffects`, which applies `scan_facts`. The identity check (`src/letterboxd-diary-identity.js`) needs the fact record of a Watchlist id (`own.factKey`, read through `LetterboxdFacts.diaryLinks`). For an id first listed by the snapshot just promoted that record did not exist yet, so the check answered `not_now` / `unavailable` **with no attempt**, the ledger row stayed due, and the id waited for the next six-hour slot. This matches the 16:30 slot observation on the card (admission `checked=0 / notNow=3`, attempts 0).

## Change

- `watchlistRepository.drainEffects(ctx, {now, only})` (`src/letterboxd-sync-repository.js`): with `only`, applies just the listed effects in the unchanged oldest-version-first order and stops **without failure** at the first pending effect that is not listed (`{drained: true, held: <effect>}`). Without `only` the behaviour is unchanged.
- `watchlistPhase.run` (`src/letterboxd-sync-watchlist.js`): after a `committed` snapshot and before `admitNew`, it calls `drainEffects(ctx, {only: ['scan_facts']})`. `retention` and `removal_enqueue` stay after the phase outcome is recorded (`afterRecorded`), not after Event delivery. A failed facts step is not fatal: admission defers the ids that still lack facts and `afterRecorded` retries the same idempotent effect.
- Not changed: the scan, the snapshot, Event outcomes, epoch/generation fences, the operation key, the retry and attempt contracts, schedules, flags, schema, authority and frozen R2.

## Red before, green after

| Test | Original `src/` + new test | Changed `src/` |
| --- | --- | --- |
| `tests/letterboxd-sync-watchlist.mjs` (order `drain, commit, drain(scan_facts), admit`; facts failure is not fatal; `no_change` adds no drain) | fails | passes |
| `tests/letterboxd-sync-effects.mjs` (real D1 repository, `only` stops at `retention`, replay applies nothing twice, the full drain finishes in order) | fails | passes |
| `tests/letterboxd-sync-bundle.mjs` 8d (real bundled Worker, real facts store and D1: a new id has no `factKey` before the scan and has one right after the phase run, before `afterRecorded`) | fails | passes |

Two existing tests encoded the old order and were updated, keeping their intent: the mixed bulk test in `tests/watchlist-membership.mjs` (`scan_facts` now runs inside the phase, the rest after the Event) and the stale-writer test 9 in `tests/letterboxd-sync-bundle.mjs` (the stale writer is now met inside the phase run first; zero stale mutations and no receipt are still asserted).

## Limitations (stated, not rounded up)

- This closes the reproduced ordering defect only. It is **not** proof of the 10-minute end-to-end SLA. Still open on the card: end-to-end latency measurement and SLA-breach visibility, the Outbreak-type case (new Watchlist LID to an existing Film with a single enriched user-facing card), the Bad Day-type case through the UI/read model, enrichment wake and EPG availability timing, the 1000-item and concurrent workloads, and natural acceptance on fresh real additions.
- The bundle test runs with the canonical catalog reader closed, so it proves that the identity check now has its input; it does not prove an admitted Film. The full identity resolution against a live Letterboxd/TMDB response was not exercised.
- A transport outage or an ambiguous identity still defers to the next slot by the existing contract; no SLA-breach status exists yet.
