# AIR-899 S5b-R R2: paced shadow load — offline recovery proposal (not a GO)

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Date: 13 Dec 2026. Offline only.
- Prior run: [R2 shadow run — STOP at load](air-899-s5b-r2-measurement-2026-12-13.md). Envelope: [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md).
- Status: proposal. Another actual R2 needs a separate owner GO. Nothing here was executed against Cloudflare.

## Problem

The single authorized R2 run stopped during shadow load. The throwaway D1 answered HTTP 429, "D1 DB is overloaded. Too many resources consumed within a 10 second window". The load phase attempted 102 requests; 101 were accepted and the 102nd was refused. The accepted requests carried 18,408 load statements, in about 12.5 s of client time and 5.2 s of provider-reported duration. Batches were sent back to back. The exhausted resource dimension and its threshold are not published or measured, and the failing table was not recorded. Pacing is therefore a hypothesis, not a proven fix.

## Change (scope)

Only the load phase of `scripts/film-search-r2-harness.mjs` changes. The settings are conservative operator choices, not measured D1 limits.

- **Pacing** (`R2_LOAD_PACE = {minGapMs: 300, windowMs: 10000, maxProviderMsPerWindow: 2500}`), applied before each insert batch:
  - **Fixed gap:** at least 300 ms after the previous batch completed. This lowers request and statement intensity even when batches report little or no provider duration.
  - **Soft duration trigger:** while provider-reported duration in the trailing 10 s window is at or above 2,500 ms, wait until the oldest entry leaves the window. This is a pre-send trigger, not a strict rolling ceiling; one batch can still overshoot it.
  - **Wait guards:** waits send nothing and never retry. Sticky STOP is checked before and after each sleep. A wait that would outlast the remaining lifecycle wall budget latches STOP `cap_wall_pace` instead of sleeping. Non-finite or non-positive inputs are refused.
  - `runShadowLifecycle` paces by default (`loadPace: null` disables it) and returns the pacing stats: batches, gap waits, window waits, waited ms, maximum window duration.
- **Load refusal:** a refused batch latches sticky STOP `load_refused`. The diagnostics carry the table id, batch index, attempted statements and bytes, the table's accepted batches and statements, its total statements, the provider code and status, and a normalized reason (`provider_429_resource_window`, `provider_429` or the provider code). The raw provider message is not included because it may contain SQL or values. The counts are this table's accepted versus attempted work. They say nothing about what the refused batch actually did on the provider.

Unchanged: the reader, oracle, eight classes and `CLASSES_DIGEST`, W/setMax, the 200-statement / 512 KiB batch bounds, identity fences, caps (including the 30-minute wall cap), shared budget, mandatory meta, sticky STOP, no retries, cleanup.

## GO delta for a future run

Everything else is identical to the accepted R2 envelope: production target `iptv` / `3fba0e0a-…` read-only, schema pin 73, a fresh throwaway shadow `iptv-s5b-r2-shadow` with guarded drop and describe-gone, STOP rules and caps. Differences:

1. The harness at the new merged blob, with `R2_LOAD_PACE` as above.
2. A **fresh** bounded production export in the same lifecycle. Nothing from the previous run's private capture is reused.
3. Load-refusal diagnostics as above, published only in their sanitized form.

## Expected cost (estimate)

The retained export row count of the previous run is not known. 366,463 is the provider's `rows_read` for the export, not a proven row cardinality. Use it only as an upper-range assumption: about 1,833 full 200-statement batches.

| Component | Estimate |
| --- | --- |
| Fixed gaps | 1,833 × 300 ms ≈ 9.2 min |
| Network round trips (observed ≈ 0.12 s per load request) | ≈ 3.7 min |
| Soft duration trigger (observed ≈ 0.28 ms per statement → ≈ 100 s provider time) | mostly overlaps the gaps, because gap time also ages the window; adds at most a few minutes |
| Load total | ≈ 13–16 min |
| Export (observed) | ≈ 1.5 min |
| Left for catalog, title resolution and traversal | ≈ 12–15 min of the 30-minute cap |

Catalog and traversal cost on the full dataset is still unmeasured. If it does not fit, the wall cap STOPs the run; raising the cap would need an explicit revised GO. If the 429 dimension is not covered by this pacing, the run STOPs again, now with table and batch recorded, and without a retry.

## Decisions for a future GO

1. Whether to run R2 again with this delta.
2. Whether to keep the proposed pacing values. A larger margin costs wall time against the unchanged 30-minute cap.

## Tests

- `tests/film-search-r2-harness.mjs` (compact, fake clock):
  - the soft trigger waits only after it is reached, and one batch may overshoot it;
  - zero-duration batches are still spaced by the 300 ms gap;
  - non-finite and invalid pacing inputs are refused;
  - a wait longer than the remaining wall budget latches `cap_wall_pace` without sleeping, and the latched STOP refuses again;
  - a STOP latched during a sleep is observed on waking, with no send;
  - a 429 on batch 2 is not retried and latches `load_refused` with the normalized reason and no raw message.
- `node scripts/film-search-r2-harness.mjs prove` runs the offline v73 lifecycle with pacing on.
