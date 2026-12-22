# AIR-816: Person units took the drain step from background Films (2026-12-22)

Read-only production observation (`catalog_enrichment_tick`, Worker logs), UTC.

- 19:20-19:38: Films in ticks 19:20-19:30, about 33 s per tick, 150 Person signals, 0 Person units.
- 20:17:22-20:19:58, after the deploy carrying #1927: 11-12 steps, 63 Person signals, 9-10 Person units, `films: 0`, about 50 s.
- 20:23:31 tick: `committedLive: 6` equals `personUnits: 6`; `committedBackground: 3` equals the Film `units: 3`. The Film work was in the `background` class, Person work in `live`.

Mechanism: the episode's committed counters chose `live` (the background share was spent), no `live` Film was due, so the Person unit was taken although background Films were due. The one-in-four Person bound applied only inside the chosen class. Before #1927 signal admission used the step budget, which hid it.

Fix: the bound is measured against due Films of either class. Offline, on the real migration chain (20 background Films, 40 Persons): before, three slices of 0 Films and 29-40 Person units; after (re-measured on `origin/main` with the AIR-1003 floor), 3-4 Films, 11-16 Film units and 8-9 Person units each with 0092 unapplied, and 3-4 Films, 9-13 Film units and 8-9 Person units with 0092 applied. The floor (5 units) is outside the shares.

Ticks of about 205-215 s started at 20:19:58. At 20:27-20:30 the logs show `film_person_unavailable` with `class: d1_overloaded` (and a programme mirror fallback). The load source is not established.

Not verified: production behaviour after the fix.

## Red `main`: the tests ran the unapplied 0092

`tests/person-enrichment-starvation.mjs` (#1889) and `tests/catalog-enrichment-person-admission-bound.mjs` (#1927) failed from `e1f82d9`: they build the schema from every numbered migration, and 0092 (AIR-982, numbered, not applied) switches on the search-index maintenance inside the canonical Person writers. Offline, same fixtures, statements counted on the D1 stand-in:

| Measure | 0092 unapplied | 0092 applied |
| --- | --- | --- |
| TMDB name unit | 36 | 48 (batch 10 → 18, plus the schema probe and index reads) |
| Other Person units (Wikidata name, portraits) | 14 | 14 |
| One Film slice, two credited Persons admitted | 366, 339, 335 | 409, 382, 378 |
| Admission signals per slice with a backlog | 59 | 59 |
| Slice with a 1,500 Person backlog: Films / Film units / Person units | 3 / 9 / 8 | 2 / 8 / 7 |
| The same slice without the backlog: Films / Film units | 4 / 14-16 | 3 / 12 |
| Floor scenario, Person units per step | 5, 5, 6, 6 | 3, 5, 5, 6 |

No lane starves. After apply, throughput per step drops because each name write costs more statements. The floor runs inside the step's statement budget, so the first step of the fixture, which also drains a 40-signal Film inbox, commits 3 of 5; later steps meet it. No drain change was made for this. Both tests now run both schemas.

Not verified: production statement counts, latency or D1 load with 0092 applied; Films with many credits, where the per-Film cost is higher than in the fixture.
