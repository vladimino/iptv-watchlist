# AIR-935 stage 2: inert Russian-first integration, offline evidence, 16 December 2026

Scope: [AIR-935](https://trello.com/c/QjnkoWUB) stage 2 ([ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md) decision 2, [AIR-781](https://trello.com/c/pFwJAMTJ) inert acceptance). Everything ran locally against the real migration chain on the sqlite3-CLI D1 stand-in. No production read or write, sync, model, TMDB, D1, R2, migration, Task or Access was used. These are fixtures: they prove the mechanics, **not** production parity.

## Caller inventory (current main)

Film resolver call sites: `canonical-film-writers` (effective localization), `canonical-metadata-sync-producer` (`conflictsFor`), `canonical-read-model` (`resolved`), `film-aggregate` (display section), `film-search-index-unit` (display title), `domain/film-dimension-parity` (facts). Receipt identity users: `film-localization-projection` (`PROJECTION_RESOLVER`, `projectionInputs`), `film-localization-reconciler` (receipt content, plan, re-proof), `canonical-metadata-sync-producer` (receipt), `film-search-index-writer` (readback verdict). There is still exactly one resolver (`resolveLocalization`); Person is not changed.

## Automated

- `tests/film-russian-first-integration.mjs` (core): descriptor identity (the active identity is byte-identical, the candidate differs, unknown identities are refused); resolver cases (value-bound `ru` wins only under the candidate; inferred basis, another language, a mismatched bound value and legacy evidence fall back to the fixed order; no verified Russian equals the active result; owner above automatic and owner revoke; typed missing); read (`resolverVersion` follows the policy); the full write path (dry run stale under the candidate, bounded apply writes projection and index under one intent that binds the candidate, terms and sort derive from the same title, repeat apply is a noop with no new receipt, the active policy sees the candidate rows as divergent, a replayed intent writes nothing, a forged resolver identity fails closed, the active policy rolls everything back as new receipts to exact parity); aliases and merge/redirect; the activation line still selects `fixed_order`.
- Regression of the active path: canonical-read-model, film-aggregate (+ bundle scope), film-dimension-parity, film-localization-projection (+ mutation), film-localization-reconciler (+ index), film-localization-repair, film-search-index-* writers, film-search-backfill, film-search-reader, film-detail-route, film-search-writer-inventory, `npm run build` (the Worker bundle scope accepts the new names). All unchanged and green.

## Not shown

Production parity; the cohort size of a re-derive; the real Wikidata evidence coverage. Those belong to the preflight of the operational envelope in the [reconciliation runbook](../runbooks/film-localization-reconciliation.md), a separate GO.
