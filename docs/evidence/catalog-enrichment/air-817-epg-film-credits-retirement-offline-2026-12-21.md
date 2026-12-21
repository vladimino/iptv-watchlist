# AIR-817: EPG `film_credits` retirement (offline)

**Captured:** 2026-12-21 (UTC), repository branch `cursor/air-817-retire-epg-credits-fd1e`. **Level L0: repository code and fixture tests only. No production read or write, no census, no flag, Task, Access, D1/R2 mutation.** Ordinary merge and deploy of this slice is the production retirement of the EPG `film_credits` writer.

Card: [AIR-817](https://trello.com/c/Rqg2B3EJ). Contract: [ADR 0269](../../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted**, option C + C-gap). This is Recovery step 2 (owner GO 21 Dec 2026 ~18:26 Europe/Madrid). Occupancy resolution (Decision 4) and the required-child helper are already live on [PR #1832](https://github.com/vladimino/iptv-watchlist/pull/1832) (`6629b923`).

## What this slice delivers

One constant flip: `EPG_FILM_CREDITS_RETIRED=true` in `src/canonical-producer-required-children.js` (not a feature flag). Together:

1. `epg_commit.requires` is `film_facts`, `person_mutation`, `person_state` (`film_credits` is not required).
2. Repair-lite / identity settlement does not block on a missing `film_credits` child. Person units stay.
3. `buildEpgPlan` / `peopleOf` does not emit `film_credits`. Catalog Enrichment remains the automatic Film-credits writer (`FILM_CREDITS_OPERATION` stays in `PRODUCER_OPERATIONS`).
4. Stored credits stay. Extras remain add-only (no DELETE).

`claims.liveParity` / `claims.retirementReady` stay false. The one production census remains AIR-897 O2-with-gaps; this slice does not run a census.

## Out of scope

No census, no flags/Tasks/Access, no D1/R2 production writes, no metadata D8c (AIR-818), no Person-unit retirement, no extras DELETE.

## Offline proof

Focused tests on this checkout (see the PR Tests section for the exact SHA and commands): `tests/canonical-producer-required-children.mjs`, `tests/canonical-handoff-readiness.mjs`, `tests/canonical-producer-driver.mjs`, `tests/canonical-producer-identity-isolation.mjs`, plus `npm run build` so the Worker scope preamble supplies the helper names.

## Limits

Not a production observation. Residual counts of the 21 Dec 2026 census are unchanged by this code. Dual-writer end in production waits on ordinary merge and deploy of this HEAD; this report does not claim that deploy has run. In-flight `film_credits` receipts of a previous EPG pass stay on the existing reconcile / `left_plan` path.
