# AIR-816: Person units took the drain step from background Films (2026-12-22)

Read-only production observation (`catalog_enrichment_tick`, Worker logs), UTC.

- 19:20-19:38: Films in ticks 19:20-19:30, about 33 s per tick, 150 Person signals, 0 Person units.
- 20:17:22-20:19:58, after the deploy carrying #1927: 11-12 steps, 63 Person signals, 9-10 Person units, `films: 0`, about 50 s.
- 20:23:31 tick: `committedLive: 6` equals `personUnits: 6`; `committedBackground: 3` equals the Film `units: 3`. The Film work was in the `background` class, Person work in `live`.

Mechanism: the episode's committed counters chose `live` (the background share was spent), no `live` Film was due, so the Person unit was taken although background Films were due. The one-in-four Person bound applied only inside the chosen class. Before #1927 signal admission used the step budget, which hid it.

Fix: the bound is measured against due Films of either class. Offline, on the real migration chain (20 background Films, 40 Persons): before, three slices of 0 Films and 29-40 Person units; after, 3-4 Films, 12-16 Film units and 3-4 Person units each.

Ticks of about 205-215 s started at 20:19:58. At 20:27-20:30 the logs show `film_person_unavailable` with `class: d1_overloaded` (and a programme mirror fallback). The load source is not established.

Not verified: production behaviour after the fix.
