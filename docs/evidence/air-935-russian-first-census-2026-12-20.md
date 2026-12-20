# AIR-935: production Russian-first census, 20 December 2026

Scope: [AIR-935](https://trello.com/c/QjnkoWUB) S3c. Read-only local walk of production D1 `iptv` after the owner chose the `local_d1` method. Census code: deployed `main` `a422e556554eb72d257b3d0df977f6a171d73208`. Completed 20 December 2026 13:15 UTC. Counts and ids only; no titles. No D1 or R2 write, sync, policy switch, Main `CONSUMER`, flag, Task or Access change.

## Method

Bounded `diagnoseFilmRussianFirstCensus` over the production Film table and term index, with the same pins and counted meter as the diagnosis. At census time the active policy was `fixed_order/v1` and the candidate was `film_russian_first/v1`.

## Result

| Measure | Value |
| --- | --- |
| `complete` | true |
| pages | 1658 |
| examined | 15823 |
| `displayChanged` | 0 |
| `divergent` | 220 (`divergentTruncated` true; id list capped at 200) |
| `identityOnly` | 220 (`identityOnlyTruncated` true) |
| work films / projectionRows / sortRows / termRows | 220 / 220 / 0 / 0 |
| `currentDivergent` | 0 |
| `projectionStale` | 220 |
| `indexStale` | 0 |
| `held` | 0 |
| `absent` | 0 |
| `unavailable` | 54 (`localization_owner_unavailable` 14, `film_person_unavailable` 40) |
| `termIndexDistinctIds` | 15823 |
| `termIndexRows` | 348877 |
| pins | Film/Person `open` / generation 2 / version 86 / baseline `verified`; owner-review `d1` / writes `open` / generation 1 |
| `pinsStable` | true |

`displayChanged` ids: none. Unavailable ids were not retained in the sanitized report.

## Limits

Unavailable Films are not matches. Truncated id lists are not a complete inventory of the 220 divergent Films. This census does not authorize deploy, stored-row convergence, or Main `CONSUMER`.

## Verdict

The changed display-title cohort is 0. Stored divergence from the candidate unit is 220 Films, all projection-stale and identity-only; term and sort rewrite work is 0. Readers that derive titles from authority can show the Russian-first result after the selector deploy; untouched stored units still need later convergence.
