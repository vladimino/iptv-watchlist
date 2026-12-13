# AIR-899 S5b-R R2: paced shadow load — offline recovery proposal (not a GO)

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Date: 13 Dec 2026. Offline only.
- Prior run: [R2 shadow run — STOP at load](air-899-s5b-r2-measurement-2026-12-13.md). Envelope: [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md).
- Status: proposal. Another actual R2 needs a separate owner GO. Nothing here was executed against Cloudflare.

## Problem

The single authorized R2 run stopped during shadow load. The throwaway D1 answered HTTP 429, "D1 DB is overloaded. Too many resources consumed within a 10 second window". By then 102 batches and 18,408 statements had been accepted in about 12.5 s of client time and 5.2 s of provider-reported duration. Batches were sent back to back. The exact resource dimension and threshold behind the 429 are not published or measured, and the failing table was not recorded. Pacing is therefore a hypothesis, not a proven fix.

## Change (scope)

Only the load phase of `scripts/film-search-r2-harness.mjs` changes:

- `createLoadPacer` / `R2_LOAD_PACE`. Before each insert batch, the harness waits until the provider-reported duration within the trailing `windowMs` (10,000 ms) is below `maxProviderMsPerWindow` (2,500 ms, about half the observed refusal rate). The wait sends nothing. `runShadowLifecycle` paces by default (`loadPace`; `null` disables it) and returns `loadPace` stats: batches, waits, waited ms, maximum window duration.
- A refused load batch now STOPs with code `load_refused`. The latched sticky STOP carries the table id, batch index, attempted statements and bytes, accepted batches and statements, the table's total statements, and the provider status and message. This closes the review's diagnostic gap.

Unchanged: the reader, oracle, eight classes and `CLASSES_DIGEST`, export, identity fences, caps, shared budget, mandatory meta, sticky STOP, no retries, cleanup.

## Expected cost under pacing

Assume the observed per-statement provider cost holds (about 0.28 ms) and roughly 366k exported rows are loaded as single-row inserts. Load would then need about 100 s of provider duration. At 2.5 s per 10 s that is about 7 min of load wall time. Together with export (about 90 s observed), catalog and traversal, this is expected to fit the 30-minute wall cap. It is an estimate; the actual traversal cost is still unmeasured. If the 429 dimension is not duration (for example rows written), the run will STOP again, now with the table and batch recorded, and still without a retry.

## Decisions for a future GO

1. Whether to run R2 again with this pacing and the same envelope otherwise.
2. The pacing values. These are engineering defaults derived from one observation and can be lowered if the owner prefers a larger margin, at a wall-time cost.

## Tests

- `tests/film-search-r2-harness.mjs`:
  - the pacer waits only when the window budget is spent and never resends;
  - a 429 on the second batch is not retried, latches `load_refused` with the full diagnostics, and refuses the next holdpoint.
- `node scripts/film-search-r2-harness.mjs prove` runs the offline v73 lifecycle with pacing on.
