# AIR-948 CI-3: producer budget, one representative of each repeated sweep

15 Dec 2026. Offline. No production read or write. Direct file times on this machine, not a CI critical path. Historical core weights were 51 (`canonical-producer-budget.mjs`) and 66 (`canonical-producer-budget-boundaries.mjs`).

Before the split, each file exited 0 in 16 s (19:27 UTC). After it, the core path exited 0 in 12 s for each file (19:30:06–19:30:18 and 19:30:18–19:30:30 UTC). The nightly path, which still runs the repeated limit, exited 0 in 16 s and 17 s (19:30:30–19:30:46 and 19:30:46–19:31:03 UTC). The wall time is `driveChain` of the real 40-film workflow. Fixture setup is one migration template plus copies.

`canonical-producer-budget.mjs` stays a split file. Core keeps the representative two-generation chain, lost-receipt recovery at the production limit, the infeasible no-write, and the fresh and same-memory replay. The same lost-receipt recovery at the test limit 3200 is nightly. 3200 is not a product cap.

`canonical-producer-budget-boundaries.mjs` stays a split file. Limit 2100 alone produces the three boundary shapes (sweep end, successor past the last unit, completion end). Limit 2300 repeats those three shapes and is nightly. The reopen path at 1750 then 1850 stays in core. `CHAIN_SUBREQUEST_LIMIT` and the other production limits are unchanged.

Open Producer and Enrichment pull requests were not edited.

Not in this slice: the remaining CI-3 families and CI-4.
