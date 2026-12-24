# AIR-997: cost of the delivered Person catalog list (offline, 22 December 2026)

Offline measurement only; no production call. It measures the delivered statements of `src/person-catalog-reader.js` (`GET /api/catalog/persons`) and compares them with the [AIR-1001 feasibility estimate](air-1001-person-catalog-query-feasibility-2026-12-22.md).

## Method

- Local D1 through `miniflare` (workerd SQLite) over the real migration chain plus the staged `person-search-index.sql`. `rows read` is the sum of D1 `rows_read` over **every** statement of one request (gates, index verdict, authorities, page, total, hydration, counters, portraits). Time is the median over 5 runs of the summed D1 statement duration on one shared container. It is **not** a production latency.
- Synthetic data at the scale of the estimate: 57,803 persons, 57,225 named; 116,600 credit rows on 15,400 films, heaviest holder 1,734 credits; 623,579 index term rows; 4,000 watched and 8,000 rating facts (9,857 distinct films); 2,000 Watchlist films.
- The programme set is a list of 2,000 film ids handed to the reader, in place of the availability window reader. That reader does **not** answer at this size: see [the programme filter](#the-programme-filter-does-not-answer-at-production-size).
- No `ANALYZE` statistics. The scripts are not committed; the plans below identify the query shape. The page size is 25.

## Results

| Request | Total | First page, rows read | ms | Second page, rows read | ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| name | 57,225 | 61,975 | 6 | 4,777 | 3 |
| name, director | 10,620 | 72,842 | 72 | 4,916 | 5 |
| name, both roles | 8,259 | 125,055 | 98 | 5,199 | 4 |
| name, watched | 44,860 | 168,735 | 121 | 16,810 | 10 |
| name, Watchlist | 12,953 | 82,076 | 111 | 49,824 | 56 |
| name, programme ¹ | 12,905 | 81,623 | 108 | 49,611 | 58 |
| name, all three filters, both roles ¹ | 1,135 | 160,246 | 195 | 86,595 | 103 |
| films | 57,225 | 413,062 | 144 | 292,667 | 113 |
| films, actor | 54,360 | 453,886 | 168 | 339,221 | 142 |
| films, watched | 44,860 | 443,655 | 186 | 347,990 | 158 |
| **films, watched, actor (worst)** | 43,284 | **486,718** | 209 | 394,205 | 182 |
| films, all three filters, both roles ¹ | 1,135 | 97,929 | 100 | 89,660 | 96 |
| watched | 57,225 | 425,040 | 187 | 304,662 | 154 |
| watched, actor | 54,360 | 465,864 | 213 | 351,216 | 191 |
| watched, watched filter, actor | 43,284 | 432,636 | 218 | 340,140 | 186 |
| watched, programme ¹ | 12,905 | 144,781 | 127 | 113,069 | 116 |
| watched, all three filters, both roles ¹ | 1,135 | 96,243 | 97 | 88,041 | 118 |
| text query, relevance | none | 6,066 to 7,730 | 3 to 5 | 6,050 to 6,096 | 3 to 4 |
| broad text, all three filters, both roles ¹ | none | 13,182 | 10 | 15,806 | 10 |
| broad text, count sort | none | 422 `query_too_broad` after 2,566 to 3,568 | 1 to 2 | | |

¹ With a programme set handed to the reader. These rows are the cost of the Person statements only; they do not show that the filter answers at this size (next section).

A browse or count request runs 23 or 24 statements in 19 round trips; a text query ran up to 43 statements in 37 round trips.

## The programme filter does not answer at production size

> Superseded on 22 December 2026 by the [one-batch window read](air-997-programme-window-one-batch-2026-12-22.md): the filter answers at this size. The text below records the state before it.

`programme=1` takes its Films from `readAvailabilityWindow`, whose default budget is 40 statements and 5,000 rows, with at most 16 Films resolved per capture. Offline, with one show per Film and the real reader:

| Films in the window | Answer of `programme=1` |
| --- | --- |
| 100, 120, 130 | 200, `programme.state` `complete` |
| 140, 150, 200, 1,000 | 503 `unavailable`, `budget_exceeded` |

The recorded production window held 14,158 rows of 6,453 stored Films ([AIR-851/852, Limits](../availability-e3-acceptance-e4-parity-air-851-852-2026-12-22.md#limits)), about 50 times the size that answers. On such a window the filter is a 503 in every order and with every text. Raising the budget is not a remedy: the independent review of PR #1908 counted 2,054 statements for a window of that size, then met `SQLITE_TOOBIG` and the 5,000-row cap. Another way to read the window needs its own decision under ADR 0271. A list without the filter does not read the window and is not affected.

## Comparison with the estimate

| Claim of the estimate | Measured on the delivered route |
| --- | --- |
| Costliest first page about 488k rows (watched-count sort plus total) | That request reads 425k. The costliest combination measured is the film-count sort with the watched and actor filters, 487k |
| Film-count sort page 402k, plus 57k for the total | 413k with the total |
| Watched filter page 192k, plus 141k for the total | 169k with the total; later pages 17k |
| Watchlist or programme page 53k, plus 32k for the total | 82k with the total; for the programme, with the set already read |
| No persisted counter is justified | Unchanged: the worst first page stays at the estimate |

The differences come from three choices: a per-Person correlated count over the covering credit index in place of a grouped join; a name page with the watched filter walks the name order and stops at the page; a count sort takes the total from the set it has already computed (`COUNT(*) OVER ()`).

## Query plans

### name, watched filter

```
SEARCH person_search_sort USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH c EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
LIST SUBQUERY 2
SCAN x USING INDEX sqlite_autoindex_personal_fact_1
CREATE BLOOM FILTER
```

### name, programme filter

```
CO-ROUTINE k
CO-ROUTINE f
SCAN json_each VIRTUAL TABLE INDEX 1:
USE TEMP B-TREE FOR DISTINCT
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH person_search_sort USING PRIMARY KEY (person_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### films, watched and actor filters (worst first page)

```
CO-ROUTINE (subquery-8)
CO-ROUTINE (subquery-6)
SEARCH person_search_sort USING COVERING INDEX person_search_sort_order (unnamed=?)
CORRELATED SCALAR SUBQUERY 3
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 5
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
LIST SUBQUERY 4
SCAN x USING INDEX sqlite_autoindex_personal_fact_1
CREATE BLOOM FILTER
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SCAN (subquery-6)
SCAN (subquery-8)
USE TEMP B-TREE FOR ORDER BY
```

`personal_fact` is read once as a set; Persons and credits are read only through their indexes. `tests/person-catalog-api.mjs` checks the plans of twelve request shapes for scans of those tables.

## Not proven here

Live D1 latency, billing or concurrency; real distributions of credits and facts; any programme-filtered answer on a production window; the route against production, where the Person index is not applied and the answer is 503 `person_search_index_unbuilt`.
