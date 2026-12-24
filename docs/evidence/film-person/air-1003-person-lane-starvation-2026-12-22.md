# AIR-1003: Person units starved during the Person bootstrap

22 Dec 2026. Offline work on `origin/main` `9dcac6c`; no production call, write, run, flag, Task, Access change or migration. Production figures below are quoted from the [card](https://trello.com/c/zkrH4LTm) (read-only diagnosis of 21–22 Dec) and were not re-read.

## Observed (card)

About 200k `person_admitted` signals pending; about 2 Person units in 25 ticks; 865 of 869 demoted Persons `due`; one tick ended with `lastError=person_lane` and no log.

## Confirmed in code and on the local migrated schema

- A step (`STEP_BUDGET`: 2500 statements, handover at 1500) consumed up to 50 Person signals in every loop iteration before any unit pick.
- Person history takes only the background share that Film background also takes, and `pickInLane` passes a Person unit only after Film units committed in the same run.
- The exception of the lane was caught with no log.
- Not in the card: the pending-signal guard of every unit outcome and of the recheck re-arm was planned over `enrichment_signal_by_state (state=?)` (`EXPLAIN QUERY PLAN` on the migrations, no `ANALYZE`), so each outcome walked the whole pending backlog. The production plan was not read.
- Also not in the card: a demoted Person whose bootstrap admission or re-arm is still pending has every unit outcome refused.

## Change

Contract: [Catalog Enrichment](../../reference/domain/catalog-enrichment.md), "Person floor, admission share and demoted-first".

**Later (2026-12-24):** the temporary demoted-first priority described below was removed after its backlog drained (owner decision). The floor, the admission share, the outcome-guard index hint and the thrown-runner handling remain.

## With AIR-816

[AIR-816](air-816-person-admission-bound-2026-12-22.md) merged first and bounds Person signal admission while Film work is due; this change uses that bound and adds no other. A floor of 5 units wholly ahead of the Film pick left no Film in the first slice of the AIR-816 model, so only one floor unit runs ahead of the step's first Film and the rest follow it. A step that its first Film ends therefore guarantees one Person unit, not five. The AIR-816 test passes unchanged: 1, 3, 3, 3 Films per slice and 1, 8, 8, 8 Person units.

## Offline measurement

`tests/person-enrichment-starvation.mjs`, real schema, production step budget, 40 history Persons, 1500 pending admissions, 40 Films, three steps:

| Step | Person units | Person signals | Films | Statements |
| --- | --- | --- | --- | --- |
| 1 | 5 | 63 | 1 | 1389 |
| 2 | 5 | 63 | 3 | 1442 |
| 3 | 6 | 63 | 3 | 1451 |

A unit is one source of one part, not one name: 5 units are not 5 names, because an absent key (`no_proven_key`) or a cooldown skip settles as a unit too. Production throughput is not measured.

## Demoted priority: cost

The inventory is read once per step, with no stop: it was tried and dropped, because work a step cannot see as due (a backed-off lookup, a backed-off AI retry) is still owed. AI retries have no attempt cap; `retry_at` paces them (1 min, 5 min, 30 min, 2 h, then 6 h). Before AIR-1003 a demoted retry waited behind the history backlog; now it is served when due, so `N` demoted Persons the model never answers cost up to about `4 × N` single-Person calls a day. `N` is not known.

## Thrown AI runner

A thrown runner error writes nothing to the `ai` row, so the same due demoted rows were picked again in every step and three throws stopped the Person lane. Turning AI off on the first throw then let one row whose input always throws disable AI for everyone. Now the first thrown AI unit of a step skips only that row or page, the second turns AI off for the step, neither counts toward the three errors, and the demoted AI page follows due retries. Tests 17 to 19. Not solved: two such rows served first turn AI off in every step; a never-attempted Person whose input throws takes the other Persons of its batch with it.

## Not verified

- Production: query plans, step rate, the cohort and pending signals of the 865, and whether `lastError=person_lane` came from the outcome guard or from D1 overload.
- Demoted Persons that hold an unusable external row were not re-armed by the demotion and get no priority.
- The once-per-run `metrics` read of the Person state (a `GROUP BY` over all work rows, in every step) is unchanged and grows with the bootstrap.
