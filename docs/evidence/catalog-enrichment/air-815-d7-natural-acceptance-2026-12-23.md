# AIR-815 D7: natural acceptance, 23 December 2026 (PASS)

Read-only production D1 SELECTs; no forced Sync, no manual write. Times are UTC. Additions were made by the Product Owner and picked up by ordinary Letterboxd Sync slots. The ceiling is ten minutes from `letterboxd_slot.closed_at` (ADR 0232, ADR 0244).

| Case | Film | Slot, `closed_at` | State before the add | Ack |
| --- | --- | --- | --- | --- |
| New | `XoYm` Anything but Ghosts (2027), `film:tmdb:1540936` | `2026-12-23T1030`, 09:38:37 | not in the catalog | `settled`, `absent`, metadata `ready` at 09:39:29 (+52 s) |
| Existing enriched | `1XEA` Patriot Games (1992), `film:tmdb:9869` | `2026-12-23T1630`, 16:31:13 | core complete at 12:58:24 | `settled`, `ready`, metadata `ready` at 16:33:22 (+2 min 9 s) |
| Existing unenriched | `3oAs` Teenage Mutant Ninja Turtles (2014), `film:tmdb:98566` | `2026-12-23T1630`, 16:31:13 | in the catalog, core `due` since 17 December | `settled`, `absent`, metadata `ready` at 16:33:32 (+2 min 19 s) |

`breach` is null on all three.

## What the measurement does not cover

- Slot `2026-12-23T1630` closed about an hour after it started: the ratings step ended `abandoned` in its removal phase and reconciliation ended `error`. The Watchlist step committed at 15:32:13, the unenriched Film had core at 15:32:33, but the final ack could only be written after the close. The ratings behaviour is outside AIR-815, is owned by [AIR-1004](https://trello.com/search?q=AIR-1004) and is not diagnosed here.
- Latency, cost, fairness, retry and backlog behaviour are covered by the offline proof (`tests/catalog-enrichment-d7-sla.mjs`), not by these three additions.
- A released Film without showings (ADR 0279) was observed separately (`sDAi`, settled `absent` at 10:43:29).
