# AIR-926: P8 production shadow backfill, run and readback (24 December 2026)

Dated evidence, UTC. It applies only to the pinned code, operation and data below. Shadow only: nothing was enabled, restored or cut over, and legacy prediction authority did not change.

## Owner approval

Owner choice of 24 December 2026 in the executor session: run `--commit` with the checkpoint, rerun from it after stops, and on a moved snapshot run a new `--review` and `--commit`, until a receipt exists; ask only on a data mismatch. No rerun or new review was needed. Before that, one approval covered a review plus one `--commit` (attempt 2 below) and a second one repeated `--commit` (attempt 3). Attempt 1 belongs to an earlier executor session.

## Pins

| Item | Value |
| --- | --- |
| Code of the commit run | `6b1952cf683ca2cb2fe411efa66d56b510931338` |
| Code of the review | `045391f159d47cc18031f54ff7836d94e7d98305` |
| Operation (binding) digest | `7dfad648f44bf99a997d1b774f5cec865f36dcbf0647382227d0c3c05fe7adb3` |
| Token digest | `a8568e3900cf3af9472ad8376939546e23ea6f49a60e6022d5395762e9188d26` (from the review) |
| Manifest digest | `c6cf999154b99534883d070d9c993bde1a9c8536a4b2b76a512affa55f371fb0` |
| Mapping digest | `73ea1dbfb1be36227c522f0a9c33dbdbdc7bab60065f0ec1bcf1f2488730a6a4` |
| Baseline receipt digest | `d066be3c4c7e1a1f837fe4340017130ce82245bcada7a0b8d3e9c8818621f8ea` |

The review (09:23–10:15 UTC) was dry complete: 5944 Films, inventoried and recorded 12511, unaccounted 0, fenced 0, unavailable 2379.

## Stopped attempts

1. Before [#2105](https://github.com/vladimino/iptv-watchlist/pull/2105): the client request budget ended the pass at 2478 of 5944 and the reason was not reported.
2. The session container restarted during the run and the process was lost.
3. Ended 12:05:32 at 2223 of 5944 on `HTTP 429`; no new writes, no receipt. Fixed with a resumable import and a 429 wait in [#2128](https://github.com/vladimino/iptv-watchlist/pull/2128).

## Successful run

Started about 12:35, ended 15:05:27, exit code 0, `wrote: true`, phase `consume`, status `acknowledged_to_watermark`, `cutoverReady: false`. Import plans 6026 (5944 holder Films and 82 control-only Films): committed 2325, replay 1322, refused 2379 (unavailable holders); 27408 statements. Provider rows written were not measured.

## Independent readback (read-only D1 queries after the run)

Run by the executor session through the operator `--status`, the D1 query connector and a one-off script comparing the commit artifact with the pointer table; raw outputs are not stored in the repository.

| Check | Result |
| --- | --- |
| Shadow pointers | 3565, one per Film: 3564 `present`, 1 `conflict`. 1322 before the run plus 2243 |
| Shadow versions | 3568, over 3565 Films |
| Fingerprint generations | 3568; 3564 pointers designate one |
| Artifact against pointers | 6026 entries: 3565 match version and generation, 2461 `absent` have no pointer, 0 mismatches |
| Witness rows | 6026 |
| Reconciliation rows | 7136: `chosen_current` 7128, `lineage` 8; lineage table 4 |
| Retry control rows | 82 |
| Acknowledgement | one row: `applied_seq` 4, `last_commit_id` `p18:main:53411`, applied main 53411, aux 2, recovery 12; binding and receipt as pinned |
| Changes after the snapshot | none: counters and journal high-water (4) equal the reviewed ones; `newCommits` 0, `fenceEpoch` 0. The 4 journal rows predate the review (main baseline 53407, counter 53411); the consume read them with 0 events and 0 apply statements and acknowledged them |
| Legacy authority | `prediction_pointer` 5970, as before the run; control `open`; main mode `d1` |

Schema version was 101 at readback (98 earlier the same day, from other work).

## Open item

`film:MYia` is stored as `conflict` (`reconciler_unresolvable`). Its remediation is a separate owner decision. Films without transferable prediction data (2379) stay without a shadow prediction.
