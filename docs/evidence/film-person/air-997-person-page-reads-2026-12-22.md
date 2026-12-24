# AIR-997: Person page reads and the programme window (offline, 22 December 2026)

Offline measurement only; no production call. It supports `GET /api/catalog/person/<id>` and `/filmography` ([contract](../../reference/api/catalog.md#frozen-response-shapes), [ADR 0271](../../adr/0271-person-catalog-public-read-contract-and-person-pages.md)) and answers the ADR's open question whether the programme window fits the availability reader's caps.

## Verdict

> The finding below was superseded on 22 December 2026 by the [one-batch window read](air-997-programme-window-one-batch-2026-12-22.md); the text records the state before it.

**The production-sized programme window does not fit `readAvailabilityWindow`.** The reader stops at its 40-statement budget (`budget_exceeded`) from 200 Films up, long before its 5,000-row cap, and the dated product window is 14,158 rows of 6,453 stored Films ([AIR-851/852, "Limits"](../availability-e3-acceptance-e4-parity-air-851-852-2026-12-22.md)). As the ADR requires, `programme=1` therefore answers `503` `programme_unavailable`; the caps are not raised and the definition is not copied. The per-Film marks of a page do not use the window: they read the page's own Films through `readAvailabilityByFilm` and are complete.

## Method

- Local D1 through `miniflare` 5.20261012.1-beta (workerd SQLite). Rows read and written are the D1 result metadata; time is one run on a shared container and is **not** a production latency.
- Schema from the real migration chain at `main` `bf3798a6` (window runs) and `b40e3213` (route runs), plus this change. Window runs were loaded without triggers. For the route runs the triggers were installed after the load, and `ANALYZE` was requested (its failure would be ignored), so planner statistics may differ from production.
- Synthetic data for the route: 15,400 Films; 30,000 Persons; 116,600 credit rows, the measured Person holding 1,729 over 1,500 distinct Films; 4,000 watched and 8,000 rating facts; 2,000 Watchlist Films; one pinned run of 14,158 shows over 6,453 Films. Window runs held four retained runs.
- Every route answer passed the frozen-shape validator. The measurement scripts are not committed.

## Window reader

| Films / rows | Options | Result | Statements | Rows read | Largest bind |
| --- | --- | --- | ---: | ---: | ---: |
| 200 / 600 | default (5,000 rows, 40 statements) | `budget_exceeded` | 40 | 9,024 | 277 B |
| 300 / 600, 450 / 900, 600 / 1,200 | default | `budget_exceeded` | 40 | 7,000 to 10,000 | not recorded |
| 2,000 / 4,800 (AIR-1001 scale) | default | `budget_exceeded` | 40 | 26,050 | 305 B |
| 2,000 / 4,800 | budget 400 | `budget_exceeded` | 400 | 102,721 | not recorded |
| 2,000 / 4,800 | budget 2,000 | complete, 2,000 Films | 519 | 10,469,582 | 5.4 MB |
| 6,453 / 14,158 (dated product window) | default | `budget_exceeded` | 40 | 24,775 | not recorded |
| 6,453 / 14,158 | 20,000 rows, budget 4,000 | `canonical_read_unavailable` | 2,054 | 417,848 | 14.1 MB |

A larger budget is not a remedy: the one complete run binds 5.4 MB, above D1's documented 2 MB string limit, and takes 519 statements.

## Route

| Request, Person with 1,500 Films | Status | Films | Statements | D1 calls | Rows read | Rows written |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| detail (counters 1,500 films, 933 watched) | 200 | | 30 | 30 | 5,790 | 0 |
| detail, Person with 4 Films | 200 | | 30 | 30 | 3,131 | 0 |
| first page, 25 | 200 | 25 | 48 | 41 | 22,295 | 0 |
| first page, 50 | 200 | 50 | 56 | 41 | 31,766 | 0 |
| last page, no-year tail | 200 | 25 | 48 | 41 | 20,586 | 0 |
| `role=director` | 200 | 50 | 56 | 41 | 29,669 | 0 |
| `status=watched` | 200 | 50 | 57 | 41 | 33,295 | 0 |
| `status=unmarked` | 200 | 50 | 57 | 41 | 31,569 | 0 |
| `watchlist=1` | 200 | 50 | 57 | 41 | 37,503 | 0 |
| `watchlist=1&status=watched&order=old` | 200 | 50 | 57 | 41 | 36,409 | 0 |
| `programme=1` | 503 `programme_unavailable` | | 49 | 15 | 27,686 | 0 |

A D1 call is one statement or one batch; many run at the same time. The number that adds latency is the count of sequential round trips, measured on the test world of `tests/person-page-route.mjs` (which pins the "after" column) by counting every call issued before a shared timer fires as one round:

| Request | Statements before | Rounds before | Statements after | Rounds after |
| --- | ---: | ---: | ---: | ---: |
| `/person/<id>` document, found | 10 | 10 | 8 | 5 |
| `/person/<id>` document, redirect | 11 | 11 | 9 | 6 |
| `/person/<id>` document, absent | 11 | 11 | 9 | 6 |
| detail | 33 | 19 | 30 | 11 |
| filmography page | 52 | 31 | 46 | 18 |

"Before" is `56b53260`. The opening fence still ends before the first content read and the closing fence starts after the last one.

All pages reported `programme.state` `complete`. The marks of 50 Films that are all on air took 22 of the reader's 40 statements and 20,956 rows. Prediction reads are not in these numbers: the Worker's prediction scope was not wired in this harness.

## Query plan of the filmography page

```
SEARCH film_person_credit_record USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
USE TEMP B-TREE FOR GROUP BY
SEARCH w EXISTS USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?)      (watchlist=1)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)                (status)
SEARCH m USING INDEX sqlite_autoindex_film_metadata_1 (film_id=?) LEFT-JOIN
SEARCH r USING INDEX sqlite_autoindex_film_redirect_1 (from_id=?)
USE TEMP B-TREE FOR ORDER BY
```

Work is bounded by this Person's own credits. No table is scanned; `tests/person-page-route.mjs` asserts it.

## Not proven

Production latency, the production distribution of credits per Person, the rows read of the prediction marks at the `film_id` route, and the live state of each authority.
