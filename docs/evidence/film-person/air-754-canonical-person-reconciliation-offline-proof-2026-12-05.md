# AIR-754: offline proof of the historical Canonical Person reconciliation (5 Dec 2026)

Dated record of card S3 ([AIR-754](https://trello.com/c/iDNPq83Z)) of [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md), scope as amended by [ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md). **Offline only.** No production D1/R2 read or write, no migration, flag, Task, producer run, model or TMDB call, no census. Everything below is reproducible with `node tests/canonical-person-reconciliation.mjs` (core suite).

## What was proven, and how

Method: a scratch sqlite database with the unapplied `0058` schema and the **real** dormant writers `mergePersons`, `splitPerson` and `rejectKeyRow`; a plan from `src/domain/canonical-person-reconciliation.js` that calls the one `canonicalPersons`; units executed through the writers; the result checked by `validateReconciliation` and by read-only SQL. Part 1 of the test is pure (the plan on persisted shapes); part 2 is the writer run.

| Scenario (realistic persisted shape) | Outcome |
| --- | --- |
| Actor and director of one human on both sources, four records joined by a corroborated Wikidata bridge | One `merge` unit, four Persons, basis `same_key`; bridge kept as a link |
| Actor/director pair of one native TMDB id | One unit; no conflict state |
| Letterboxd and TMDB record sharing an imdb key obtained from `external_ids` | One unit, basis `external_bridge` |
| Letterboxd and TMDB records with no shared key, joined by one shared accepted name on a verified Film | One unit, basis `co_credit` |
| Namesakes (two TMDB ids, one name, no evidence) | No unit; computed `same_name` candidate |
| Missing ids (`person:role/` record without evidence) | Stays alone |
| Wrong bridge: native 801 asserts native 800's id | No unit; computed `conflicting_keys`; native claims untouched |
| Dense co-credit (three Letterboxd and two TMDB records, one film, one name) | No unit; `ambiguous_co_credit`; nothing chosen |
| Owner `same` with no authenticated writer yet | `pending_owner_same`, never `applied`; plan not `complete` |
| Owner `different` between bridge-joined records / on a shared native key | Refused candidate / informational issue, no unit |
| Multi-source credits (Letterboxd and TMDB credits on three Films, one unverified) | Carried through unchanged |
| New assertion makes a key ambiguous after a merge (a second native TMDB id asserts the imdb key) | `split` unit (native-closed) first; the join is `blocked_by_split` until it is applied, then `ready` |
| Wrong row rejected afterwards | The next delta re-offers the union; a partially merged human continues from its current Persons |
| Bridge that justified a merge rejected | `split` unit; the writer executes it; validation passes |

Measured on the scratch database (record-keyed facts compared **without** `person_id`): the counts and the byte content of `person_record`, `person_record_external_id`, `person_record_alias` and `film_person_credit_record` were identical before and after the baseline (**no record, evidence row, alias or credit created, copied or deleted**); `person_merge_member` held exactly one row per moved record; the stored `person_key_claim` rows equaled the claims derived from the membership; all seven read-only validation queries returned 0; after the delta and the correction the only count change was the three newly arrived records and their aliases.

Interruption and replay: after the first pass of two units the process was "killed"; the plan recomputed from the database offered exactly the remaining units, a cursor resumed at the same place, a stale copy of an applied unit returned the writer's `already: true` no-op, and the delta loop ended when the recomputed plan was empty. Deterministic pseudo-random worlds (40 rounds) showed that `planDelta` equals the full plan restricted to the closure of the changed records and that no human straddles the closure boundary.

## Bounds and what is not proven

- A unit above a writer cap (Persons 8, moving records 96, key rows 88, split groups 6, and for `co_credit` 400 credit rows) is `continuation_required` with the exact bound, counted, never offered as ordinary work, and keeps `complete` false. It is not an unresolved identity and not an exclusion.
- **Structural bound** (randomized assertion, no census): at most one TMDB and one Letterboxd native value per human, hence at most four native records; only keyless records joined by an explicit bridge row can add members. The classes that can still exceed a cap are more than 88 key rows on one human, a `co_credit`-only join over more than 400 credit rows, and more than eight Persons through keyless records.
- **Not delivered:** a writer that can execute such a unit. A chain step must still be provable against the full holder set, which one bounded batch cannot assert, so this needs a new writer contract (material design choice, a Concept Brief on the card, owner direction before O2), not a larger cap.
- Live data was **not** read: whether any human exceeds a cap is unknown. The O2 preflight answers it by running this plan on a read-only snapshot (runbook), at no extra census.
- The owner writer is card S5; owner `same` stays pending until then. Production behaviour of provider data is not asserted.

## Documentation and scope

Updated: [Canonical Person reference](../../reference/domain/canonical-person.md), [D1 schema contract](../../reference/data/d1-schema.md) (read-only queries, no schema change), the new [reconciliation runbook](../../runbooks/canonical-person-reconciliation.md), and both evidence indexes. No Mermaid diagram changed. `0058` and the PR 1247 pin are untouched.
