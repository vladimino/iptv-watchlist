# EPG successor attempt killed in the archive handoff (AIR-917)

Date: 10 December 2026 (UTC). Status: production observation (read-only L0) and offline profile; no change to the memory behaviour is claimed.

## Production observation

After the owner-approved single `clear_quarantine` (Trello AIR-917, 10 Dec 2026 21:41 Madrid) the natural hourly `ensure` created the successor `epg_20261210_1` of the same run on version `2232452e-8ff7-41d0-81b3-f6c654e6896d` at 22:00:32Z. Its first step, read from Workers Observability with the markers of #1437:

| UTC | marker |
|---|---|
| 22:01:04.2 to 22:01:05.7 | `epg_input_scan` (1.45 s; `epg_scan_inputs` count 14,313; `epg_scan_parse` items 291, count 13,967) |
| 22:01:17.8 | `epg_programme_read` exit and `epg_report_build` exit (12.1 s; items 383, count 1,694) |
| 22:01:18.8 | `epg_pre_seal` exit, `seal_stage` enter |
| 22:01:19.4 to 22:01:36.4 | plan: view (count 14,077), manifest, reentry (items 1,983, segments 64, 17.0 s), collect (items 2,310, count 13,967), chain (count 10,263); `seal_stage_plan` exit 16.3 s |
| 22:01:36.4 | `seal_stage_archive_begin` enter (items 2,310) |
| 22:01:39.4 | `Worker exceeded memory limit.` |

The scan, the pre-seal span and the plan completed on this attempt; the kill came 3.0 s after `seal_stage_archive_begin`, before the first `seal_stage_archive_segments` marker (every 16th segment, so fewer than 16 of 64 segments were done). The earlier 10 Dec attempts were killed in the plan or the scan, so the kill point is not fixed: it moves with timing. This attempt ran before the projection of #1447 was deployed.

## Offline profile of the seal (Node proxy, `scripts/epg-path-a-feasibility.mjs`, 128 MiB cap)

- Seal peak, heap + external, three runs on main `2c0a931`: 124 to 125 MiB (heap 83 to 85, external 40 to 41). With `ARCHIVE_SEGMENT_CONCURRENCY` 1 instead of 2: 120 to 125 MiB, so the window concurrency is not what sets the peak.
- Live set after a forced GC: 53.8 MiB at `seal_stage_archive_begin`, of which the retained scan is about 38 MiB; the peak window is the archive (total 105 to 110 MiB at its markers, `arrayBuffers` 26 to 31 MiB in flight, 3.6 MiB after the archive).
- The seal run survives a V8 old-space cap of 64 MiB and runs out at 56 MiB (external memory is not capped in Node), so the stand's live heap is well below the production limit.

## Limits

The stand does not reproduce the production kill: Node heap + external is not isolate accounting, the stand's file-backed bucket copies each body, and the isolate's base memory and uncollected garbage are not modelled. The in-flight `arrayBuffers` of the stand overstate the production figure; the share of the production kill that belongs to the archive windows, the retained scan or the isolate base is not known.

## Change delivered with this note

Observability only: `seal_stage_archive_grouped` (after the departures are grouped by segment) and `seal_stage_archive_segments` every 4th segment instead of every 16th, so the next kill is placed to within four segments. Same closed vocabulary and integer fields; no behaviour change.
