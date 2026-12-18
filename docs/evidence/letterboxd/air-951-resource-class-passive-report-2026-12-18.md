# AIR-951 resource-class passive evidence report (successor) — 18 December 2026

[AIR-951](https://trello.com/c/8afyVxpR) · [ADR 0260](../../adr/0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md) decisions 2, 5 and 9 · successor of the [16 Dec 2026 report](air-951-resource-class-passive-report-2026-12-16.md), which stopped at missing inputs. Passive and read-only: no upstream request, production write, mode change, flag or Scheduled Task was made for it. Executor: Claude Code; the L0 export was taken by the Controller ([request](https://trello.com/c/8afyVxpR#comment-6b22d6f837c69b9f5e0067dc), [export](https://trello.com/c/8afyVxpR#comment-6b253d527d0de27a1fb63fd9)).

## Result: INSUFFICIENT EVIDENCE, E1 not confirmed, activation NO-GO

`scripts/letterboxd-resource-class-evidence-report.mjs` (unchanged) ran on the normalized export. The window is fixed by the mode history, not tuned: from the first Cloudflare-mode canary slot ([activation evidence](../d1-migration/air-571-letterboxd-sync-activation-2026-11-22-23.md)) to the instant the mode became `enforce`.

| Fact | Value |
| --- | --- |
| Window | `[2026-11-22T21:30:00.000Z, 2026-11-29T23:25:02.536Z)` |
| Mode history | `off` from the window start; `observe` from 2026-11-28T07:12:23.806Z (rev 1, [AIR-609](../catalog-enrichment/air-609-observe-2026-11-29.md)); `enforce` from 2026-11-29T23:25:02.536Z (rev 2, [AIR-610](../catalog-enrichment/air-610-enforce-2026-11-29.md)). The live row (enforce, revision 2, `updated_at` 1795994702536, `resource_isolation` `off`) agrees |
| Source | Cloudflare D1 `iptv` `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, SELECT-only, exported 2026-12-18T14:02:08.452Z, no `LIMIT`; 88 rows read, 0 written |
| Coverage | `expectedSlots` 29, `slotsRead` 29, `missingSlots` none; 58 of 58 events, all delivered; the first post-enforce slot (2026-11-30T0430) is outside the window |
| `coverageComplete` | **false** (one unknown slot) |
| E1 (pre-enforcement divergent slots) | **0**: no confirmed Diary challenge slot with a genuine Watchlist success in the exported evidence (the one unknown slot is not proof of absence) |
| E2 | observed 0, contrary 0, **unknown 1** |
| Status | `insufficient`; `activation` false |

The evaluator's `diaryChallengeSlots` is 1 because it counts any slot whose Diary outcome is a challenge **or unknown** for E1/E2; here that single slot is the unknown one, not a challenge. The other 28 slots are documented healthy Diary runs (event `state` finished, 1 page, 50 rows, no reason or cause) with a genuine Watchlist outcome (Watchlist receipts across all 29 slots: 11 `committed` and 18 `no_change`, including the excluded unknown slot, which is `no_change`; every reason empty, every receipt equal to its slot and inside its due window) and are not applicable to E1/E2.

The unknown slot is `2026-11-27T2230`: the Ratings event is `error` with `lease_lost` and has no Diary payload. The run history API keeps only the 10 most recent runs (`RECENT=10`), so the historical run is not confirmable; it is **not** reclassified as a challenge or as healthy. Its Watchlist outcome was `no_change` with a receipt, but an unknown Diary outcome keeps the slot `unknown` by the evaluator's rule.

## What this does and does not prove

- E1 is unreachable from this history: no pre-enforcement challenge is confirmed in the exported evidence (the unknown slot is not absence), so nothing shows a challenge with an independent Watchlist success. Resource independence is therefore not supported, and `supports` is not claimed.
- Nothing here is contrary evidence either: no contrary slot is confirmed in the exported evidence.
- The hypothetical class stays `unknown`: the historical plain-header challenge, `effectiveClass` and `retryAfter` facts were not extracted (November logs not retrieved), and no confirmed challenge candidate would need them. The `actual` cooldown per slot is unknown: `observe` may have written the general cooldown and no per-slot rows exist, so this report does not claim none was written.
- E1 excludes enforce by definition: slots under enforce cannot change E1 (this is not a claim that every post-enforce slot failed; 14 Dec 22:30 Madrid was a genuine success under enforce, and the eight most recent slots were challenge-triggered cooldown skips). Passive acquisition of `supports` would need a future natural pre-enforcement-like Diary challenge with an independent Watchlist success, which the enforce mode prevents; this is an external blocker of ADR 0260, not a missing export. Do not repeat this research without a new fact or an owner decision.

## Reproduction

Input: [`air-951-resource-class-l0-export-2026-12-18.json`](air-951-resource-class-l0-export-2026-12-18.json), the normalized export (slot key and due time per cadence slot, Ratings `finished` with an empty reason except the one `error`/`lease_lost` slot, the Watchlist outcome with an empty reason, and the receipt: slot key, event outcome, `successAt`, `snapshotVersion`). `dueAt` is the Madrid slot time minus one hour in UTC (November). The Controller's SQL (no `LIMIT`) joined `letterboxd_slot` with the `ratings` and `watchlist` rows of `letterboxd_slot_event` for `due_at < '2026-11-29T23:25:02.536Z'` and read `payload_json` fields (`runId`, `outcome`, `reason`, `cause`, `state`, `diary`, `slot`, `lastSuccessAt`, `snapshotVersion`).

```
node scripts/letterboxd-resource-class-evidence-report.mjs --format json docs/evidence/letterboxd/air-951-resource-class-l0-export-2026-12-18.json
```

Actual output: `expectedSlots` 29, `slotsRead` 29, `missingSlots` `[]`, `e1.divergentSlots` 0, `e2` `{observed 0, contrary 0, unknown 1}`, `coverageComplete` false, `status` `insufficient`, `reasons` `["unknown_slots_are_not_absence_of_contrary_evidence"]`, `activation` false; one slot row, `2026-11-27T2230`, verdict `unknown`, mode `off`, pre-enforcement, hypothetical `unknown`, actual `unknown`. This matches the Controller's static prediction.

## Natural acceptance (Controller L0, 18 Dec 2026 15:01 Madrid)

`ratings_sync_status`: the 8 most recent slots (16 Dec 16:30 to 18 Dec 10:30) all have Ratings `blocked` and Watchlist `rate_limited` with `upstream_cooldown`, reconciliation `deferred`; the last Diary run is `blocked` / `challenge_page_1` with 0 pages; the cooldown block is the general `letterboxd` challenge until 18 Dec 10:46 Madrid, `stale` true; health `degraded`, last verified success Ratings 14 Dec 22:31:07.890 and Watchlist 14 Dec 22:31:53.940 Madrid, `missedRecent` 0, `eventsPending` 0. The 16 Dec 22:30 slot also failed. The read model is truthful and recovery is not confirmed; the next natural slot is 18 Dec 16:30. Production writes 0, no upstream request. The isolation switch stays `off`; AIR-951 stays open.

## Boundaries

Offline evaluation of a Controller export. It authorizes no activation, mode, flag, schedule or data change. The owner decides any activation separately, after an independent acceptance of this evidence; with `insufficient` evidence the switch stays `off`.
