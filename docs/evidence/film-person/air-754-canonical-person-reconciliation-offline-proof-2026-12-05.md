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

- `ready` is the writer's accept: the planner mirrors the writer's reads and bounds (Persons 19 and split groups 6, the exact 60-statement batch limit; the size of each bound JSON list, 512 KiB). A unit over a byte bound is `continuation_required` with the exact exceeded bound, counted, never offered as ordinary work, and keeps `complete` false. A human of more Persons than one batch fences is planned as chained steps (`chained`, `remainingAfter`).
- **Structural bound** (randomized assertion, no census): at most one TMDB and one Letterboxd native value per human, hence at most four native records; only keyless records joined by an explicit bridge row can add members.
- **Writer change (this PR, real shared writer).** The count caps on moving records (96), key rows (88), credit rows (400) and the neighbourhood (24 records, 12 Persons) are removed: every list is one bound JSON value (`json_each`), refused only above 512 KiB, with the exact holder, revision, key-row and membership assertions unchanged. Statements and binds are constant in the number of records, holders and credits. Checked in: ensembles of 25/60/300 other holders through the real writer with a holder arriving and a revision racing between read and commit, restart replay, equal statement cost, a person with 600 raw credit rows, and (part 9d) a 130-record human merged in chained steps and split again, every batch within the 60-statement limit; and (part 9e, `maxBinds: 100`) a split whose moved part has 101 records, which failed with `too many SQL variables` while the decided records were bound one per record and now commits losslessly with a proven replay. The 512 KiB list bound is an engineering margin under D1's 2 MB per bound value; a list above it has no continuation and remains an explicit `continuation_required` exception for the O2 preflight. The remaining limits are real D1 limits: 19 Persons per merge batch and 6 new Persons per split batch (the shared revision fence uses two statements per Person), handled by chained merge steps and multi-command splits. Not proven: the Worker runtime and subrequest budget at production scale (O2 preflight).
- **Delta limit:** a delta is a closure-scoped plan and never says `complete`; the S4 causal watermark must hand over the revision manifest and the Film-verification diff, and the final full validation against the live state is the only proof.
- Live data was **not** read: whether any human exceeds a cap is unknown. The O2 preflight answers it by running this plan on a read-only snapshot, at no extra census. The owner writer is card S5; owner `same` stays pending until then.

## Documentation and scope

Updated: [Canonical Person reference](../../reference/domain/canonical-person.md), [D1 schema contract](../../reference/data/d1-schema.md) (read-only queries, no schema change), the new [reconciliation runbook](../../runbooks/canonical-person-reconciliation.md), and both evidence indexes. No Mermaid diagram changed. `0058` and the PR 1247 pin are untouched.
