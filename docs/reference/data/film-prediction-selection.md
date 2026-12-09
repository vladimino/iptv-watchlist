# Computed selection planner (dormant, node P5 of ADR 0245)

Module: `src/film-prediction-selection.js` ([AIR-885](https://trello.com/c/cvZ2CoQN), [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 3, 4, 6, 7, 15 and 16, Accepted). Built on the relational repository tables of [P2](film-prediction-repository.md) (schema 0064) and the canonical model-input basis of P3 (`src/prediction-model-input.js`). Offline proof: `tests/film-prediction-selection.mjs`; evidence: [AIR-885](../../evidence/prediction/air-885-p5-selection-planner-2026-12-09.md).

**Status: dormant.** No Worker file, route, runner, submit path or reader imports it (asserted). It issues SELECT statements only: no write, no verdict memo, no queue row, no progress cursor, no lease, no R2, no network, no model. The legacy queue document and `buildPredictionQueue` keep serving unchanged. A dry run and a real selection are the same call (a selection writes nothing in either case), so a dry run is the exact preview. Retirement of the queue document is P12, not this node.

## What it computes

`createSelectionPlanner(db, {providers, verdictOf, now, pageSize, retryBudget})` returns `select`, `inspect`, `diagnostics`, `page` and `planStatements`.

`select({size, context})` returns one manifest, `{ids, recovery, ordinary, outcome, unfilled, skippedMigration, unclassifiedTail, measured}`. `context` is `{now, profileHash, schemaVersion, promptVersion}` (the active profile values; the planner reads no profile authority). The manifest follows decision 6 exactly:

- **Readiness before order (Q1).** A Film is ready when it is eligible (admitted, not retired or redirected, not documentary or concert, lid-only exclusion closed), its model input is available, it is not exhausted (`attempts >= 10`, ADR 0152), not in backoff (`retry_at` in the future) and not staged. A backed-off or exhausted Film never blocks a ready lower one.
- **Needs work.** No current pointer or a `conflict` pointer is `missing`. A current pointer is `refresh` when its current fingerprint generation is missing or invalidated, the bound fingerprint hash differs from the current one, the stored material basis differs from the current one (proven change), or a recovery intent denies its version. A profile, schema or prompt difference is refresh only when the residual verdict says `stale` (or `unknown`). An unknown legacy basis is not work (B1, no mass regeneration).
- **SQL-exact necessary predicate (decision 3).** `possibly` is a no-false-negative condition over every authoritative input and is computed in D1; a Film is excluded by it only when every input is present, equal and clean. The residual compatibility verdict (ADR 0035) is evaluated in code on the page by the injected `verdictOf`. Without it a Film whose only difference is a version difference is not decidable and the traversal ends `unknown`.
- **Categories and order (P2, F1, U1).** Hot, Watchlist, proven not watched, unknown, proven watched; first match wins. Inside Hot the exact order of `buildPredictionQueue` (rank, expiry for rank 0 only, available now or today, missing before refresh, non-migration before migration, earliest start, `discoveredAt` descending, `film.id`); inside the others F1. The sort key is computed by D1; the F1 rule "non-migration before migration" inside a group of equal keys is applied by holding the group's migration Films until the group ends, so a consumer that stops early never reads the rest of the group.
- **Composition (R2, M2).** `R = N >= 2 ? max(1, floor(0.4 N)) : 0` protected recovery slots read as the first `R` of the recovery order (an indexed anti-join separates recovery from the ordinary fill; no intent is evaluated eagerly); one ranked ordinary fill across migration and non-migration with the migration share `ceil(0.5 S)` limiting only competition; the skipped migration Films and then the remaining recovery candidates fill unused slots **only on a proven exhaustion**.
- **Typed ending.** `filled` (the tail is not scanned and is reported `unclassifiedTail`, never empty), `exhausted` (the keyset frontier is empty), `resource_limited` (a concrete allowance such as `budget.statements` was reached) or `unknown` (a read failed). The last two never widen the recovery share and never descend.

`inspect(filmIds, context)` answers eligibility, readiness, category, work class, possibility and flags for named Films with the same predicates. `diagnostics(context)` returns, per category, the SQL frontier (`possibly`, an upper bound), the exact `missing` and `provenRefresh` counts and the derived age of the oldest ready work (`now - max(admission, input availability, end of backoff)`; nothing is stored). `diagnosticDifferences(manifestIds, queueIds)` reports differences against the stored queue as a **diagnostic**; the queue is not an oracle.

There is no arbitrary cap: `pageSize` (default 100) is an engineering page of the keyset, never a stop. The numbers `BATCH_SCAN_LIMIT` and `RECOVERY_SCAN_LIMIT` of the queue document are not used.

## Facts of other domains: typed relations (gates X1 to X4)

A provider is `{sql, binds}`, one indexed SELECT of the owning domain returning the columns below; the planner embeds it as a join keyed by `film_id` so D1 computes readiness and order in one statement and no collection is decoded in code. The planner owns none of these facts.

| Provider | Columns | Gate | Without it |
| --- | --- | --- | --- |
| `admission` (required) | `film_id, discovered_ms, eligible, model_input_ready` [, `input_available_ms`] | X1, X2 | `provider_required` |
| `hot` | `film_id, rank (0 or 1), expires_in_ms, available, earliest_start_ms` | X3 | nobody is Hot |
| `membership` | `film_id` | Watchlist | nobody is a member |
| `watched` | `film_id, state ('true' or 'false')` | X4 | every Film is `unknown` (U1) |
| `start` | `film_id, earliest_start_ms` | X3 | no start tie-break |
| `recovery` | `film_id, cohort_ms, denied_version_id` (active, unexpired, cohort-matching intents only) | recovery re-key (P8) | no recovery |
| `basis` | `film_id` and the current basis in the `BASIS_COLUMNS` of P3 | X2 | material staleness is not selected |

`watchedStateOf(read)` is the three-valued conversion (only explicit evidence gives true or false). Concrete production providers are the work of the owning gates and of the runner wiring (P6); this node ships none and activates nothing.

## Cost model and what is not claimed

The statement bounds what is **returned and decoded** (one page of at most `pageSize` rows, one verdict call per page); it does not bound what D1 reads: the driver is the owning domain's admitted set, each Predictions-owned fact is a keyed SEARCH, and the page is ordered with a temporary B-tree. `measured` reports statements, rows returned, pages, examined and rejected Films. This is reported, not capped; whether it is acceptable on production-sized data is for the activation evidence, and a verdict memo or an index is introduced only if that measurement proves it necessary (none is created here; the P0 memo-invalidation scenarios are therefore not delivered). Not delivered: the runner and submit on the new contract (P6), the concrete providers, the comparator (P4), the baseline (P10), the cutover (P11).
