# AIR-997: cost of the delivered Person catalog list (offline, 22 December 2026)

Offline measurement only; no production call. It measures the delivered statements of `src/person-catalog-reader.js` (`GET /api/catalog/persons`) and compares them with the [AIR-1001 feasibility estimate](air-1001-person-catalog-query-feasibility-2026-12-22.md).

## Method

- Local D1 through `miniflare` (workerd SQLite) over the real migration chain plus the staged `person-search-index.sql`. `rows read` is the sum of D1 `rows_read` over **every** statement of one request (gates, index verdict, authorities, page, total, hydration, counters, portraits). Time is the median over 5 runs of the summed D1 statement duration on one shared container. It is **not** a production latency.
- Synthetic data at the scale of the estimate: 57,803 persons, 57,225 named; 116,600 credit rows on 15,400 films, heaviest holder 1,734 credits; 623,579 index term rows; 4,000 watched and 8,000 rating facts (9,857 distinct films); 2,000 Watchlist films.
- The programme set is a list of 2,000 film ids handed to the reader. The cost of the availability window reader itself is **not** included (the estimate has 9,601 rows for its driver selection).
- No `ANALYZE` statistics. The scripts are not committed; the plans below identify the query shape. The page size is 25.

## Results

| Request | Total | First page, rows read | ms | Second page, rows read | ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| name | 57,225 | 59,929 | 7 | 2,731 | 3 |
| name, director | 10,620 | 70,796 | 73 | 2,870 | 4 |
| name, both roles | 8,259 | 123,009 | 105 | 3,153 | 5 |
| name, watched | 44,860 | 166,689 | 120 | 14,764 | 9 |
| name, Watchlist | 12,953 | 80,030 | 120 | 47,778 | 64 |
| name, programme | 12,905 | 79,577 | 123 | 47,565 | 64 |
| name, all three filters, both roles | 1,135 | 158,200 | 220 | 84,549 | 114 |
| films | 57,225 | 411,016 | 151 | 290,621 | 118 |
| films, actor | 54,360 | 451,840 | 187 | 337,175 | 167 |
| films, watched | 44,860 | 441,609 | 213 | 345,944 | 179 |
| **films, watched, actor (worst)** | 43,284 | **484,672** | 231 | 392,159 | 207 |
| films, all three filters, both roles | 1,135 | 95,883 | 127 | 87,614 | 125 |
| watched | 57,225 | 422,994 | 214 | 302,616 | 183 |
| watched, actor | 54,360 | 463,818 | 246 | 349,170 | 239 |
| watched, watched filter, actor | 43,284 | 430,590 | 246 | 338,094 | 208 |
| watched, programme | 12,905 | 142,735 | 137 | 111,023 | 125 |
| watched, all three filters, both roles | 1,135 | 94,197 | 125 | 85,995 | 121 |
| text query, relevance | none | 4,020 to 5,684 | 5 to 7 | 4,004 to 4,050 | 4 to 7 |
| broad text, all three filters, both roles | none | 11,136 | 9 | 13,760 | 8 |
| broad text, count sort | none | 422 `query_too_broad` after 1,543 to 2,545 | 1 | | |

A browse or count request runs 21 or 22 statements in 17 round trips; a text query ran up to 41 statements in 35 round trips.

## Comparison with the estimate

| Claim of the estimate | Measured on the delivered route |
| --- | --- |
| Costliest first page about 488k rows (watched-count sort plus total) | That request reads 423k. The costliest combination measured is the film-count sort with the watched and actor filters, 485k |
| Film-count sort page 402k, plus 57k for the total | 411k with the total |
| Watched filter page 192k, plus 141k for the total | 167k with the total; later pages 15k |
| Watchlist or programme page 53k, plus 32k for the total | 80k with the total |
| No persisted counter is justified | Unchanged: the worst first page stays under the estimate |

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

Live D1 latency, billing or concurrency; real distributions of credits and facts; the availability window reader on a production window; the route against production, where the Person index is not applied and the answer is 503 `person_search_index_unbuilt`.
