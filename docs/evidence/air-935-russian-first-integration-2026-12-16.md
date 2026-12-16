# AIR-935 stage 2: inert Russian-first integration, offline evidence, 16 December 2026

Scope: [AIR-935](https://trello.com/c/QjnkoWUB) stage 2 ([ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md) decision 2, [AIR-781](https://trello.com/c/pFwJAMTJ) inert acceptance). Everything ran locally against the real migration chain on the sqlite3-CLI D1 stand-in. No production read or write, sync, model, TMDB, D1, R2, migration, Task or Access was used. These are fixtures: they prove the mechanics, **not** production parity.

## Caller inventory (current main)

Film resolver call sites: `canonical-film-writers` (effective localization), `canonical-metadata-sync-producer` (`conflictsFor`), `canonical-read-model` (`resolved`), `film-aggregate` (display section), `film-search-index-unit` (display title), `domain/film-dimension-parity` (facts). Receipt identity users: `film-localization-projection` (`PROJECTION_RESOLVER`, `projectionInputs`), `film-localization-reconciler` (receipt content, plan, re-proof), `canonical-metadata-sync-producer` (receipt), `film-search-index-writer` (readback verdict). There is still exactly one resolver (`resolveLocalization`); Person is not changed.

## Automated

- `tests/film-russian-first-integration.mjs` (core): descriptor identity (the active identity is byte-identical, the candidate differs, unknown identities are refused); resolver cases (value-bound `ru` wins only under the candidate; inferred basis, another language, a mismatched bound value and legacy evidence fall back to the fixed order; no verified Russian equals the active result; owner above automatic and owner revoke; typed missing); read (`resolverVersion` follows the policy); the full write path (dry run stale under the candidate, bounded apply writes projection and index under one intent that binds the candidate, terms and sort derive from the same title, repeat apply is a noop with no new receipt, the active policy sees the candidate rows as divergent, a replayed intent writes nothing, a forged resolver identity fails closed, the active policy rolls everything back as new receipts to exact parity); aliases and merge/redirect; the activation line still selects `fixed_order`.
- Regression of the active path: canonical-read-model, film-aggregate (+ bundle scope), film-dimension-parity, film-localization-projection (+ mutation), film-localization-reconciler (+ index), film-localization-repair, film-search-index-* writers, film-search-backfill, film-search-reader, film-detail-route, film-search-writer-inventory, `npm run build` (the Worker bundle scope accepts the new names). All unchanged and green.

## Review delta (Controller HOLD on fbb5ec6)

- P1.1: the ordinary producer path binds one policy. Tests cover content/digest derivation (historical digest byte-identical), plan branches including exact with a mismatched or unknown identity, the writer with its same-batch index unit, the real `applyFilmLocalizationProjection` receipt under the candidate, a pending fixed-order intent and a pending candidate intent each classified `superseded` without writing.
- P1.2: authority-derived policy proof and policy-bound full parity (zero differences, no orphans under the candidate; refused under fixed order), the real `filmSearchResponse` and `filmDetailVerdict` over the candidate-derived fixture with the injected `displayTitles` seam, aliases, owner promote, owner conflict, owner revoke and the actual merge unit planner. The raw readback is documented as not a policy proof. The operator entrypoint is the existing `film_search_backfill`, which takes no policy argument.
- P1.3: the transition envelope is replaced by a Concept Brief (switch first, then converge, versus a fenced window that needs a new authority).

## Second review delta (Controller delta HOLD on c92ffc2)

- P1.2a: `diagnoseFilmSearchParity` adds the combined `policyConverged` verdict (existing `zeroDifferences` semantics unchanged); `readFilmSearchPolicyProof` reports `indexless` when no index assessment exists. Isolated real-schema tests: projection-only divergence, missing schema, exact both; candidate aggregate display section; several Films with alphabetical order and match behaviour under the candidate, including the missing and wrong hits of an unconverted Film.
- P1.3a: the Concept Brief now separates ordinary producer supersession from reconcile recovery (a recorded intent re-proves under its own policy and can still commit, shown by a test), requires a reviewed drain and disposition of old-policy artifacts as a condition, and describes missing and wrong search hits and ordering for Option A.

## Not shown

Production parity; the cohort size of a re-derive; the real Wikidata evidence coverage. Those belong to the preflight of the operational envelope in the [reconciliation runbook](../runbooks/film-localization-reconciliation.md), a separate GO.
