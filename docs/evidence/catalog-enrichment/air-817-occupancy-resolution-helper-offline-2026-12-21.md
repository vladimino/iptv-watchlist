# AIR-817: occupancy resolution and required-child helper (offline)

**Captured:** 2026-12-21 (UTC), repository branch `cursor/air-817-occupancy-05fa`. **Level L0: repository code and fixture tests only. No production read or write, no census, no flag, Task, Access, D1/R2 mutation, no EPG `film_credits` retirement.**

Card: [AIR-817](https://trello.com/c/Rqg2B3EJ). Contract: [ADR 0269](../../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted**, option C + C-gap). This is Recovery step 1 (implementation). Recovery step 2 (production retirement GO) is not this slice.

## What this slice delivers

1. **Occupancy resolution (Decision 4), live in C1.** `Plan.creditSource` chooses a source from applicable anchors and any published C1 expected set. Mixed stored extras set `gap: credits_other_namespace` and do not freeze writes when a source can be chosen. A published one-source plan is not switched because extras of the other namespace exist. The producer upserts missing pairs of the chosen source add-only; extras stay. Occupancy-gap terminals are a third drain stream (`OCCUPANCY_PART_WHERE`); `RUNNABLE_PART_WHERE` stays the due/deferred_repair predicate so the 0047 partial index still matches. The producer reopens the chosen-source occupancy row to `due` before fetch. A due credits sibling of the other source is excluded from `toFetch` and typed `other_credit_source` only after fetch (epoch- and identity-fenced). Census currentness passes the plan source as `publishedSource`, so mixed extras on a current plan are extra counts, not `plan_unproven:credit_source_not_rederivable`.
2. **Required-child helper (Decision 3), live values unchanged.** `src/canonical-producer-required-children.js` owns `epg_commit.requires`, repair-lite/settlement blocking, `buildEpgPlan` / `peopleOf` emission of `film_credits`, behind `EPG_FILM_CREDITS_RETIRED=false` (not a feature flag). Live required children remain `film_facts`, `person_mutation`, `person_state`, `film_credits`. One later constant flip is Recovery step 2.

## Out of scope

EPG `film_credits` still emitted and still listed in `epg_commit.requires`. No writer switch, no census, no flags/Tasks/Access, no D1/R2 production writes.

## Offline proof

Focused tests on this checkout (see the PR Tests section for the exact SHA and commands): `tests/catalog-enrichment-plan.mjs`, `tests/catalog-enrichment-credits-namespace.mjs`, `tests/catalog-credits-census.mjs`, `tests/canonical-producer-required-children.mjs`, plus `npm run build` so the Worker scope preamble supplies the helper names.

## Limits

Not a production observation. Residual counts of the 21 Dec 2026 census are unchanged by this code. Occupancy resolution becoming live in production waits on ordinary merge, deploy and the next C1 drain; this report does not claim that drain has run.
