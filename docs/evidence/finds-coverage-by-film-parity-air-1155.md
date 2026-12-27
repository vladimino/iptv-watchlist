# AIR-1155: Finds and coverage parity, storage keys against `film.id`

Status: the queries are prepared and tested offline (`tests/finds-parity.mjs`). **No production measurement is recorded yet.** The switch is not merged before the product owner has seen the numbers.

## How to run

`node scripts/finds-parity.mjs` prints SELECT-only statements. Run each against the production D1 database, read only.

| Statement | Answers | Read it as |
|---|---|---|
| `pin` | marker, replay mark, row count of the pinned run | The others are valid only for `mode=d1`, `cutover=open` and a non-null `replayedAt`. Run `pin` again afterwards; a changed `generation` voids the set |
| `vetoes` | survivors the identity-evidence veto refuses | Must be empty; the statements assume no vetoed survivor |
| `findsFilms` | Films per outcome: `disappears`, `appears`, `shows_both`, `shows_fewer`, `shows_more`, `same` | Finds old against new |
| `findsCauses` | lost and gained show slots and Films, by cause | Lost causes are `<row class>:<identity reason>` or a key and Film mismatch |
| `coverage` | Films, in-window old and new, leaving and entering, each with a prediction | Coverage footer and runner event snapshot |
| `coverageCauses` | the same by cause | |

## Limits of the measurement

It does not apply the page limit, the stale-version list or the title suppression, and assumes the `film_id` prediction route. It returns counts and causes only, no titles and no ids, except `vetoes`, whose output must not be copied into the repository.

## Result

Measured on production D1 (SELECT only) on 2026-12-27, generation 551, replayed run, 19 028 show rows; the pin was the same before and after.

| Measure | Old reading | By `film.id` |
|---|---|---|
| Finds films (without the page limit) | 44 | 44, all `same` |
| Films with a showing in the window | 7 309 | 7 309, none leaving or entering |

The veto statement returned 412 ledger rows (206 pairs). Every pair is one accepted historical assert with one inference-only restriction, which identity mode suppresses, so no survivor is vetoed. Had all 206 been vetoed, 200 films would have left the coverage window.
