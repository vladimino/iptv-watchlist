# AIR-818: field effect of the EPG Film metadata input (L0)

**Date:** 2026-12-27 (UTC). **Source:** production D1 `iptv`, read-only `SELECT` on `canonical_write_receipt`. No write, flag, run or R2 access.

**Query scope:** `state='applied'`, `origin='epg'`, `operation IN ('film_facts','film_metadata')`, `settled_at>='2026-12-21'`.

| Measure | Result |
| --- | --- |
| Receipts, all `measure_state='measured'` | 360 |
| First and last `settled_at` | 2026-12-22T17:52:11Z, 2026-12-26T18:19:52Z |
| `stored_differs`, `attributed_kept`, `disagreement` refusals | 0, 0, 0 |

A second query over `settled_at>='2026-12-23'` (359 receipts on 25 and 26 December) returned 0 `fills`, 0 `adoptions`, 0 `replacements` and 0 `agreed`.

**Reading:** in this window the EPG metadata input changed no `film_metadata` field.

**Limits:** a short window after the poster cutover, not a field-by-field parity census. The counters do not cover `film_sync_state` or `film_dimension` writes. It is input to the owner's retirement decision, not a PASS of AIR-818.
