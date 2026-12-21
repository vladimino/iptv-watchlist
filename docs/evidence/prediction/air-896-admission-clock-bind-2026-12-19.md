# AIR-896: admission clock bound into the admission relation and missing-work diagnostics

Captured 19 Dec 2026 (UTC), pinned to the migration prefix through 0083, L0 (`tests/film-prediction-admission-provider.mjs`, `tests/film-prediction-selection.mjs`, real migrated sqlite stand-in). No production read or write, no schema, no migration, no activation. It follows the dormant provider delivered on `main` at `9a46ee60`, rebased onto current `main` `0e737f87`, and the remaining X1 composition: a usable bound contract, not a card Done.

## What was unbound

The dormant builder already returned a nullable admission clock as a separate SQL relation. The composed `admission` provider did not carry `admitted_ms`, and P5 diagnostics aged both missing and refresh work from `need_arose_ms`. A labelled stand-in could put the admission time on the need fact; the real provider could not.

## What is bound

`admissionProvider` now LEFT JOINs the nullable clock and returns `admitted_ms`. Without a route discriminator the value is NULL for every Film. A discriminator still proves creation only for the first settled receipt of that route; an attach, a later settlement, a pair and a merge survivor stay as before.

When the admission relation supplies `admitted_ms`, P5 `diagnostics` ages missing work from that clock and the model-input availability. Detection uses the outer SELECT list, including the unwrapped `admissionProvider` SQL whose structural predicate contains nested `FROM` clauses. A proven refresh still ages from `need_arose_ms`. A NULL clock is unknown age: it is not replaced by discovery order, input availability alone, or the refresh need. Unknown age does not change eligibility, readiness or selection. A labelled stand-in that omits `admitted_ms` keeps the previous missing-work fallback on `need_arose_ms`.

Refresh-clock delivery remains X2/P6. Model-input readiness remains X2. No total mint discriminator is claimed: without one the honest clock is unknown, which does not block this composition.

## Reproduce

```bash
node tests/film-prediction-admission-provider.mjs
node tests/film-prediction-selection.mjs
```

The admission-provider test includes the unwrapped builder in `diagnostics`. A `SELECT *` wrap is not the composition path.

## Limits

This is offline L0 evidence of the dormant bound contract. It is not an independent review, not a merge, not a production observation, and not X1 acceptance. AIR-896 stays open until independent review, merge, post-merge CI/deploy and Controller acceptance of the usable contract.
