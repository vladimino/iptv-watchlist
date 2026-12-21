# AIR-816: inert canonical poster readers (ADR 0244 node D8a)

**Date:** 2026-12-21 (UTC). **Card:** [AIR-816](https://trello.com/c/xuJ72JqK). **Decision record:** [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) (Accepted, D8a). Prerequisites [AIR-814](https://trello.com/c/qW7SvUlp) D6 and [AIR-961](https://trello.com/c/l65BguOr) are complete on the live card.
**Code state:** branch `cursor/air-816-d8a-poster-1041` from `main` `feb36e66`. **Kind:** offline only. Real migration chain on scratch sqlite, synthetic Films. No production read or census, no Worker route, no migration, flag, Task, D1 or R2 write. **No live parity claim and no reader was switched.** Live switch, retirement and R2 deletion stay behind a separate owner GO.

## What this slice delivers

| Item | Result |
| --- | --- |
| Consumer-side facts | `src/canonical-poster-read.js`: SELECT-only reads of identity, redirect, `film_metadata.poster`, poster field digest, metadata dimension protection and `film`/`*`/`0` state, chunked at 1500 |
| Typed absence | `src/canonical-typed-absence.js`: the drain's current-anchor rule, re-derived; drain and settle closures unchanged |
| Verdict reuse | Imports AIR-961 `canonicalPosterVerdict`; dormant helper and fixtures are not rebuilt |
| Display mapping | `present` → stored `https://` URL; every other state → `{poster:null,source:null}`; no fallback |
| Canonical negatives | Not invented. Default evidence is unavailable, so work is non-actionable. R2 index remains the live authority |
| Live consumers | Unchanged: `catalogPosters`/`posterFor`, Film page, programme/watchlist, `/api/admin/posters`, Admin health, Monitor, weekly writer, R2 negatives, outbox |
| Bundle | Neither new module nor the verdict is in `bundledModules()` |

## Offline proof

`tests/canonical-poster-read.mjs` (core): bound present poster; redirect to survivor, including a batch of survivor plus redirected id in both request orders and a later hop onto a survivor or intermediate already resolved for another requested Film; typed absence → `missing`; raw NULL without coverage → `unknown`; non-https value keeps readiness and display unreconciled; absent identity; redirect cycle; failed metadata read → unknown; supplied negative hold; every stand-in statement is SELECT and row counts do not change; request cap; coverage counts. `tests/canonical-poster-verdict.mjs` still passes; its dormancy check allows only the unbundled reader to import the verdict.

## Still open on AIR-816 (not decided here)

1. Canonical per-part negative representation and TMDB-id → `film.id` migration.
2. TTL owner disposition (legacy 90 days unchanged).
3. Reconcile readiness/display predicate.
4. Finds cache fallback owner disposition after live parity.
5. Programme/watchlist branch parity.
6. ADR 0240 outbox carry/drop, no duplicate.
7. Live parity of every consumer, then separately authorized retirement and any R2 delete.

## Commands

```bash
node tests/canonical-poster-read.mjs
node tests/canonical-poster-verdict.mjs
```
