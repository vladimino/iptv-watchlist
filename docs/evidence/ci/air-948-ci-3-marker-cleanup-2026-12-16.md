# AIR-948 CI-3: classification markers name the real gated calls (cleanup from the #1622 review)

16 Dec 2026. Offline, test-only. Built on `b56c54c`. No production read or write, no runtime, limit, scenario or gate change.

## Problem

[PR #1622 review](https://github.com/vladimino/iptv-watchlist/pull/1622#pullrequestreview-6359005967) left a cleanup: the markers for `canonical-producer-budget-narrow-3200` and `canonical-producer-budget-boundary-2300` pointed at the message of an `assert.ok(true, ...)` placeholder inside the gated callback. Deleting the real call (`lostReceipts(3200)`, `boundaryAt(2300)`) left the marker in place, so `tests/test-classification.mjs` still passed.

## Change

- `tests/canonical-producer-budget.mjs` and `tests/canonical-producer-budget-boundaries.mjs`: the two `assert.ok(true, ...)` lines are removed; the callbacks contain only the real calls.
- `tests/test-classification.mjs`: the markers are now `await lostReceipts(3200)` and `boundaryShapes(await boundaryAt(2300))`. A new guard check rejects a placeholder marker and builds a mutant of each file with the callback body emptied, requiring that the mutant no longer contains the marker while the original does.

## Proof

- `node tests/test-classification.mjs`: passed (1022 files, core 925, non-functional 37, split 34, 46 gated checks).
- Removing the real `await lostReceipts(3200);` line from the file made the existing loop fail with `canonical-producer-budget-narrow-3200 keeps its check`; the file was restored.
- `node tests/canonical-producer-budget.mjs` and `node tests/canonical-producer-budget-boundaries.mjs` pass in the core suite; with `IPTV_TEST_SUITE=non-functional` both pass (about 33 s each directly).

Out of scope: remaining CI-3 files, CI-4 final acceptance, nightly failures.
