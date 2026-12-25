# AIR-1132: migration 0106 applied and airing history backfilled — 25 December 2026

[0106 runbook](../../runbooks/airing-history-0106-apply.md) · [backfill runbook](../../runbooks/airing-history-backfill.md) · [ADR 0298](../../adr/0298-airing-history-is-one-compact-row-per-broadcast-slot.md). Times are UTC.

**Outcome: applied and backfilled, readback holds. Natural acceptance of the live capture is pending.**

Authority: the Product Owner approved both operations ("apply and backfill") in the chat choice picker on 25 December 2026.

## Migration 0106

| Item | Value |
| --- | --- |
| Operator | `d1-migration-window-production.mjs --window v105` |
| Manifest digest | `a3b1d7936c0edeafc175e27d7ba0512343e6380a7bffa706b1f1a42e8275bbe8` |
| Operator digest | `5e7ac9af776a591890fd65e513333504751cc8508f985de6a6aade8c644b9b4b` |
| Before | version 105, chain verified, 0 family objects |
| Applied | 05:05:31 |
| After | version 106, chain verified, 3 objects, `already_at_target` |
| Time Travel bookmark before | `00002a51-00014099-0000514c-0ee7ee57f2916626c5ce6226196a60e3` |
| Time Travel bookmark after | `00002a51-000140a1-0000514c-895ec7585f1e1048878de891e6707091` |

## Backfill

Run after the apply with `scripts/airing-history-backfill.mjs`.

| Item | Value |
| --- | --- |
| Dry run | 51 runs, 448 624 eligible rows (with repeats across runs) |
| Apply | 249 statements |
| Rows in `airing_history` | 205 277, of which 74 574 have `canonical_film_id` |
| Channels | 716 |
| `start_ms` range | 1793377139000 (30 Oct 2026 16:18:59) to 1798128049000 (24 Dec 2026 16:00:49) |
| D1 size | 3 076 460 544 bytes before the apply window, 3 132 309 504 bytes after the backfill |

## Not yet proven

The next publication has not been observed. Acceptance: the Worker logs `airing_history_capture` and no `airing_history_capture_missed`.
