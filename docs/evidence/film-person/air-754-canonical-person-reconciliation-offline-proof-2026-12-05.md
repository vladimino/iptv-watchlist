# AIR-754: offline proof of the historical Canonical Person reconciliation (5 Dec 2026)

Dated record of card S3 ([AIR-754](https://trello.com/c/iDNPq83Z)) of [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md), scope as amended by [ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md). **Offline only.** No production D1/R2 read or write, no migration, flag, Task, producer run, model or TMDB call, no census. Everything below is reproducible with `node tests/canonical-person-reconciliation.mjs` (core suite).

## What was proven, and how

Method: a scratch sqlite database with a scratch copy of the `0058` schema (the proof never touched production) and the **real** dormant writers `mergePersons`, `splitPerson` and `rejectKeyRow`; a plan from `src/domain/canonical-person-reconciliation.js` that calls the one `canonicalPersons`; units executed through the writers; the result checked by `validateReconciliation` and by read-only SQL. Part 1 of the test is pure (the plan on persisted shapes); part 2 is the writer run.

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
| Owner `same` already realized / not yet executable | `applied` (never undone) / `pending_owner_same`; plan not `complete` while any is pending |
| Owner `different` between bridge-joined records / on a shared native key | Refused candidate / informational issue, no unit |
| Multi-source credits (Letterboxd and TMDB credits on three Films, one unverified) | Carried through unchanged |
| New assertion makes a key ambiguous after a merge (a second native TMDB id asserts the imdb key) | A `ready` detach of the native TMDB record: the planner tries each part as the kept one and picks the command whose groups the writer's own `planSplit` reproduces exactly (separating b-actor would leave it joined to the arriving neighbour and is refused by the real writer, nothing moves). The ambiguous state is validated before any owner rejection (no Person spans two humans, claims parity, every record mapped); the join waits (`blocked_by_split`), and after the owner rejects the wrong rows it is `ready` and commits |
| Bridge that justified a merge rejected | `split` unit, one command; the writer executes it; validation passes |
| Human of keyless records joined by one key, three rows rejected afterwards (four humans in one Person) | One `splitPerson` command, one revision bump, four Persons; a stale revision is refused; a restart is `already` |
| One Person holds A, L and K; the owner joined L+K (no bridge rows) | The writer's own `planSplit` (no owner decisions) would split [L,K] into two groups, so the planner keeps [L,K] and separates A; the real writer commits it and L+K stay one association. If no single command is exact (two owner-joined pairs plus A) the unit is `pending_owner_same`, never `ready` |
| Mixed native and co-credit human | Basis `co_credit` (only that basis loads credits); the writer commits it |
| Ensemble: one human whose key is also held by 25 other records | `continuation_required` (`neighborRecords`, cap 24); the real writer refuses the same shape |

Measured on the scratch database (record-keyed facts compared **without** `person_id`): the counts and the byte content of `person_record`, `person_record_external_id`, `person_record_alias` and `film_person_credit_record` were identical before and after the baseline (**no record, evidence row, alias or credit created, copied or deleted**); `person_merge_member` held exactly one row per moved record; the stored `person_key_claim` rows equaled the claims derived from the membership; all seven read-only validation queries returned 0; after the delta and the correction the only count change was the three newly arrived records and their aliases.

Interruption and replay: after the first pass of two units the process was "killed"; the plan recomputed from the database offered exactly the remaining units, a cursor resumed at the same place (a cursor of another snapshot or membership, or a bare position, restarts at the first ready unit), a stale copy of an applied unit returned the writer's `already: true` no-op, and the delta loop ended when the recomputed plan was empty. Deterministic pseudo-random worlds (40 rounds) showed that `planDelta` equals the full plan restricted to the closure of the changed records. Validation proved: exact claim parity (a missing, extra or wrong-owner stored claim fails, no supplied claims is not a pass), a stale supplied plan fails, and `compareFacts` fails on a lost or altered row, reports arrivals, and allows only a rejected bridge row.

## Bounds and what is not proven

- `ready` is the writer's accept: the planner mirrors the writer's reads and caps (Persons 8, moving records 96, key rows 88, split groups 6, credit rows 400, neighbour records 24, neighbour Persons 12). A unit over a cap is `continuation_required` with the exact exceeded bound, counted, never offered as ordinary work, and keeps `complete` false. It is not an unresolved identity and not an exclusion.
- **Structural bound** (randomized assertion, no census): at most one TMDB and one Letterboxd native value per human, hence at most four native records; only keyless records joined by an explicit bridge row can add members.
- **Feasibility check of the neighbourhood caps (offline, scratch sqlite, repository writer unchanged).** A temporary copy of `src/canonical-person-membership.js` outside the repository raised only `NEIGHBOR_RECORDS_CAP`/`NEIGHBOR_PERSONS_CAP` and replaced the two per-record evidence reads (`IN (?,?,...)`, one bound parameter per record) and the per-Person revision loop with `json_each(?)` over one JSON parameter; `outsideFence` already asserts the exact holder tuples and every neighbour revision by JSON bulk binding. Under the D1 stand-in with `maxBinds: 100` (D1's bound-parameter limit), the 25-holder ensemble that the delivered writer refuses (`film_person_bounded`) committed, and so did ensembles of 60 and 300 other holders, with the exact holder fence unchanged. So the 24/12 neighbourhood caps are not forced by the 100-parameter limit; they come from the per-record `IN` binds and the sequential per-Person reads, which JSON bulk reads remove. **Not examined, so not claimed:** the caps on Persons (8), moving records (96), key rows (88) and raw credits (400), which are about the size of one atomic batch and the cost of the proof, and the Worker subrequest and runtime budget at production scale. Whether a real atomicity or consistency trade-off remains there is the specific question for owner direction.
- **Not delivered:** a writer that can execute a capped unit. Whether the writer's neighbourhood caps become an exact uncapped fence is a writer-contract decision (Concept Brief on the card, owner direction before O2); S2b is not silently reopened.
- **Delta limit:** a delta is a closure-scoped plan and never says `complete`; the S4 causal watermark must hand over the revision manifest and the Film-verification diff, and the final full validation against the live state is the only proof.
- Live data was **not** read: whether any human exceeds a cap is unknown. The O2 preflight answers it by running this plan on a read-only snapshot, at no extra census. The owner writer is card S5; owner `same` stays pending until then.

## Documentation and scope

Updated: [Canonical Person reference](../../reference/domain/canonical-person.md), [D1 schema contract](../../reference/data/d1-schema.md) (read-only queries, no schema change), the new [reconciliation runbook](../../runbooks/canonical-person-reconciliation.md), and both evidence indexes. No Mermaid diagram changed. `0058` and the PR 1247 pin are untouched.
