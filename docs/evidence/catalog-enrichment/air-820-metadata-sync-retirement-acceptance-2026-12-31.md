# AIR-820: acceptance of the `metadata_sync` retirement, 31 December 2026

Recorded in [AIR-820](https://trello.com/c/TYmbu7i0) on 31 December 2026 (17:50 Madrid, 16:50 UTC) from read-only checks. This file copies that record; the change that adds it ([AIR-821](https://trello.com/c/9dvgSlVo)) did not read production again.

| Criterion | Result |
| --- | --- |
| Two natural EPG runs complete | 30.12 17:21 and 31.12 17:16 Madrid, generations 554 and 555 |
| No `metadata_sync_breakdown` log | None since 30.12 02:00 Madrid |
| No new `metadata_sync` receipt | Still 29; the last is of 20 November |
| The three objects unchanged | `metadata.json` last written 20 November; `titles.json` and `people.json` 15 November |

The acceptance of operation step 3 of the [retirement runbook](../../runbooks/metadata-sync-retirement.md) passed.
