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

Not measured.
