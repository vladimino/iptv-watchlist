# AIR-951 resource-class passive evidence report — 16 December 2026

[AIR-951](https://trello.com/c/8afyVxpR) · [ADR 0260](../../adr/0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md) · dated 16 Dec 2026, passive and read-only. No upstream request, production write, mode change or Scheduled Task was made for it.

## Result: INSUFFICIENT EVIDENCE (no `supports`, no activation)

`scripts/letterboxd-resource-class-evidence-report.mjs` requires one dated JSON export with an explicit window, source and export time, every cadence slot exactly once, and the mode history of the window. The authorized L0 sources reachable from the Executor session do not provide that input:

| Needed | Available to this session | Consequence |
| --- | --- | --- |
| Per-slot Diary and Watchlist outcomes, reasons and snapshot receipts for a dated window | No: the read-only IPTV MCP `ratings_sync_status` returns the live pipeline, run, cursor and queue state, not slot history; there is no authorized SQL read of `letterboxd_slot` / `letterboxd_slot_event` here | Slot coverage unknown |
| Mode history (`upstream_coordination` revisions over time) | No: only the current row is readable, and no historical mode record exists in a read-only source | Pre-enforcement slots cannot be derived; E1 unknown |
| Actual cooldown rows and writers per slot | Current rows only, no history | Actual-versus-hypothetical comparison unknown |

Status: `insufficient`; `coverageComplete: false`; E1 and E2 unknown. Unknown is not the absence of contrary evidence, and nothing here supports switching the resource-class isolation on.

## Closing the gap

The Controller (or an owner-authorized L0 read) can export the slot rows with their ratings/watchlist events, receipts, decision-5 facts and the mode history for a dated window into the input shape documented in the script header, and run the script. This does not gate schema delivery: numbering and applying the staged package stay separate owner-gated steps that need no E1 result, and the switch-on is a further, separately gated activation that the owner decides after reading a report. This document is the report artifact; the script is the evidence tool.
