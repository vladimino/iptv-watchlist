# AIR-946 O4b — EPG publication window — 15 Dec 2026

Offline. SQLite 3.45.1. `epgPublicationWindow` in `src/catalog-enrichment-drain.js` is unchanged. VM steps are `.stats vmstep` on a local file. They are not billed `rows_read`.

## Where the statement runs

The drain asks `writesHeld` at a canonical write boundary and before an upstream fetch when the previous run yielded. Inside one run the answer is reused for `HOLD_CACHE_MS` (5 seconds). The function itself does not cache: the next call reads again. A live stage is one statement. No live stage adds the EPG lease, a primary-key read of `discovery_lease`. The function reads no `sqlite_master` row. The drain's universal-capability read is once per loop and is a different gate. The Discovery source-ref probes are not on this path. Neither was changed.

The cited Insights counts (9,136 calls and 4,909,086 rows read on 14 Dec, 4,683 calls and 2,519,454 rows read in the first nine hours of 15 Dec UTC) are about 537 returned-or-scanned rows per call. That matches one visit of the historical `published_epg_stage` table. The lease read is one row.

## Same data, current indexes and one index on a copy

2,000 rows in `published`, plus one `loading` claim and one `validated` claim. No index covers `(state, claim_expires_at)`. The only index is the primary key `programme_run_id`.

| statement | plan | VM steps | answer |
| --- | --- | ---: | --- |
| `SELECT MAX(claim_expires_at) … claim_expires_at>?` | `SEARCH published_epg_stage` | 8,034 | the later live claim |
| the same filter `ORDER BY claim_expires_at DESC LIMIT 1` | `SCAN` plus a temporary b-tree | 8,040 | the same claim |
| the `MAX` after `CREATE INDEX published_epg_stage_live_claim ON published_epg_stage (claim_expires_at) WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL` on a copy | `` `--SEARCH published_epg_stage USING INDEX published_epg_stage_live_claim (claim_expires_at>?) `` | 18 | the same claim |
| the `LIMIT 1` form on that copy | the same index search | 15 | the same claim |

`LIMIT 1` does not reduce the work on this SQLite. The partial index does, from 8,034 steps to 18, and it does not change the answer. Those step counts are the observed run. The core suite does not require the unindexed statement to stay above a number, so a later planner cannot fail delivery by making the scan cheaper. The comparison lives in the nightly scenario `epg-publication-window`. The index is not in the tree: a numbered migration needs an assigned number and its own apply approval. The 5-second reuse and the 15-second recheck stay as they are.

## Answers that stay

Several live stages return the greatest `claim_expires_at`, capped at now plus 15 seconds, evidence `epg_stage`. A null claim, an expired claim and a `published` stage do not count. A claim equal to now is not ahead. A claim inside the 15 seconds is the `until`. A stage wins over a later EPG lease. No stage and no lease, and a null claim alone, return null. A failed stage probe falls through to the lease. Two failed probes return null. A claim renewed between calls is the next answer. A live stage does not read the lease.
