# AIR-1133: published EPG staging row cleanup, 25 December 2026

One-off removal of the `published_epg_stage_row` rows of stages already `published` on production D1 `iptv`, run on 25 December 2026 (UTC) with owner approval of the operation (chat picker). The figures are those of the operation as handed to the executor of this record; production was not queried again to write it. Why the rows existed: [census](air-1133-epg-stage-rows-census-2026-12-25.md).

## Recovery point

Time Travel bookmark taken before the apply, about 01:23 UTC: `00002a51-000049ea-0000514c-64f50dbfa6fb816e44f6098f66cc80b9`. It is not a standing restore procedure: a restore rewinds the whole database and needs its own owner approval.

## Result

| Measure | Value |
| --- | --- |
| D1 size before | 4,768,149,504 bytes |
| D1 size after the first stage | 4,763,906,048 bytes |
| D1 size after all stages (01:30 UTC) | 3,076,460,544 bytes |
| Stages cleaned | 548 |
| Rows removed | 1,208,129 (1,826 with the first stage, 1,206,303 with the rest) |
| `liveClaims` | 0 |
| Stage headers | 548, unchanged |
| `published_epg_stage_chunk` rows | 2,809, unchanged |
| Final dry run `publishedRows` | 0 |

The size fell by 1,691,688,960 bytes.

## Accepted loss

The dry run reported `showRowsNotLive=24`: 24 slots (channel, start) whose staged Film the live rows of their run no longer held, so the staging rows were their only copy. The owner accepted losing them before the apply. The earlier programme documents and members of superseded replacements were also removed and were not counted.

## Retirement

The cleanup script, its test with the classification entry and its runbook are deleted in the change that adds this record. The publisher deletes staging rows in its commit batch, so no recurring cleanup is needed.
