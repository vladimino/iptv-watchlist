# AIR-948 P1 incident: `canonical-metadata-sync-producer.mjs` depended on the calendar date

16 Dec 2026. Offline, test-only. Built on `d6faacd`. No production read or write, no production code, policy, classification, runner timeout, workflow or required check changed.

## Incident

[Run 49791083847](https://github.com/vladimino/iptv-watchlist/actions/runs/49791083847) on `d6faacd`: shards 1 and 2 passed, shard 3 failed, Deploy skipped. The log ([job 153398553744](https://github.com/vladimino/iptv-watchlist/actions/runs/49791083847/job/153398553744)) at 12:02:10 UTC: `canonical-metadata-sync-producer.mjs:282`, `12 !== 24`; 1 file failed of 320 and 180 were not started.

## Cause

The fixtures date their records at `T = 2026-11-16T12:00:00Z` (`metadataAt`, `synopsisFetchedAt`). The test runs the real `src/worker.js` step in a `vm` context and passed it the real `Date`. The step treats a record as fresh when `Date.now() - metadataAt < 30 days` and then takes 24 films per step; otherwise it takes 12 and fetches each film page. From `T + 30 days` = 16 Dec 2026 12:00 UTC every fixture is stale, so the step took 12 films and the test saw cursor 12 instead of 24. A defect of the fixture, not of the production freshness rule.

## Change

`tests/canonical-metadata-sync-producer.mjs` only:

- `workerCtx(CanonicalMetadataSync, files, {now, fetchImpl})` gives the VM a `Date` fixed at `now` (default `T + 1 h`): `new Date()` and `Date.now()` answer `now`; every other form (`new Date(value)`, `Date.parse`, `Date.UTC`) is the real Date. Only that VM is affected. The SQLite stand-in and the imported modules keep the real clock. All existing scenarios (cursor 24 then 25, retry, incomplete intent cleanup, held, the unexpected-fetch guard, breakdown outcomes) and their assertions are unchanged.
- A new block checks the freshness boundary on the controlled clock: one millisecond under 30 days is fresh (cursor 24, no film-page fetch); exactly 30 days and a year later are stale (cursor 12, 12 film-page fetches, 12 failures). The stale fetches go to a recording stub that refuses with a named error, so the 12 failures are the intended branch and no unexpected fetch is swallowed. The step also asks Wikidata for the Russian title on both sides of the boundary, as before; the block allows only that query besides the film pages.

## Proof

The process clock was replaced by a preload that fixes the global `Date` (`node -r fakeclock.cjs`), the file run on each:

| Process clock | Before (`d6faacd` test) | After |
| --- | --- | --- |
| 2026-11-20 00:00:00Z | ok | ok |
| 2026-12-16 11:59:59Z | ok | ok |
| 2026-12-16 12:00:01Z | `12 !== 24` | ok |
| 2027-03-01 00:00:00Z | `12 !== 24` | ok |

Run on the real clock at 12:18 UTC on 16 Dec 2026, the `d6faacd` test failed with `12 !== 24` and the fixed test passes.

## Limits

Not a general audit of other tests for calendar dates; none was done in this change.
