# AIR-897: Predictions X2, live coverage measurement (addendum to the 21 Dec matrix)

Captured 24 Dec 2026 (UTC), main `265c3b25`. Level L0: read-only `SELECT`s on the production D1 `iptv`. No write, producer run, re-arm, flag or model call. Aggregates are separate statements, not an atomic snapshot. Universe: `film` minus `film_redirect` sources (16 068 Films); retired identities were not excluded separately.

This adds measurements to the [21 Dec matrix](air-897-x2-field-coverage-after-d6-2026-12-21.md). It does not change that page or accept X2.

## Scalars

| Missing | Films |
| --- | --- |
| `film_metadata` row | 5 |
| `year` / `runtime` / `synopsis` / `genres` | 11 / 17 / 6 / 26 |

The 12 Dec O1 audit had a metadata row for only 32% of Films. That gap is closed.

## Original title

No Film has an empty `film.original_title`. 10 499 have a value-bound `titleSource` whose value equals the stored title; 5 570 do not. Of those 5 570:

- 5 554 had their `core`/`tmdb` part settled before the AIR-933 delivery (13 Dec 10:13 UTC), so the fixed writer has not observed them again; 6 have no `core`/`tmdb` row; 10 were touched afterwards or are not terminal.
- 2 382 store a Cyrillic string. 1 000 of the 5 570 have a `prediction_current` row (188 of the Cyrillic ones), 379 are on the Watchlist.

A random sample of 25 Cyrillic unproven titles held at least 15 that are Russian translations of foreign films (for example `film:tmdb:11411` stores «Супермен 4: В поисках мира», `film:tmdb:103328` «Корпорация «Святые моторы»»). This judgement is from general knowledge, not from a TMDB comparison. Extrapolated, the order of magnitude is 1 400 Films; it is an estimate, not a census. Non-Cyrillic unproven titles were not assessed.

So the G2 residual is not only missing proof: the stored **material** value is wrong for a part of it. AIR-933 is Done and no open card was found that owns the residual re-arm. The mechanism is already specified in the [AIR-933 evidence](../catalog-enrichment/air-933-g2-original-title-tmdb-core-2026-12-12.md#residual-population-not-closed-by-this-card).

Update, 24 Dec 2026: the Product Owner chose (executor session choice) to correct the residual before P10. The work is tracked in [AIR-1101](https://trello.com/c/H9Oyrhcp). This records the decision only; it does not authorize the re-arm or any other production write, and does not by itself accept X2.

## Credits

| State | Films | Watchlist | With `prediction_current` |
| --- | --- | --- | --- |
| director and actors present, no credits part due | 13 308 | 136 | 1 929 |
| both present, a credits part due | 1 565 | 257 | 468 |
| no credits, a part due | 1 124 | 5 | 1 |
| no credits, part complete | 9 | 0 | 1 |
| one role missing | 62 | 0 | 3 |

"Due" includes refreshes and does not by itself mean an incomplete cast. Among Films with a due TMDB part that holds a plan (1 100), 1 098 store fewer credits than the plan expects and 968 at most half (9 863 stored against 47 847 expected in total); 108 of the short ones have a prediction, 1 is on the Watchlist. Watchlist Films otherwise hold large casts (average 37 to 52 actors in the two main groups).

The 21 Dec census counted 1 885 `plan_resumable/tmdb` Films; the nearest figure here is 1 100. The definitions are close but not identical, so this indicates drain, not a measured rate. 1 411 due TMDB plan rows had not been updated since 21 Dec.

## Not measured

Full digest or pair parity, correctness of non-Cyrillic originals, upcoming-programme subset (`published_film_show` returned no future rows), and what the legacy runner currently sends as `original`.

[Registry](../README.md). No production write is authorized.
