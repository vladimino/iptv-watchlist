# AIR-1001: Person catalog query feasibility (offline, 22 December 2026)

Offline measurement only; no production call. It supports [ADR 0271](../../adr/0271-person-catalog-public-read-contract-and-person-pages.md) (Proposed).

## Method

- Local D1 through `miniflare` 5.20261012.1-beta (workerd SQLite). `rows_read` is the D1 result metadata; time is the median of 7 runs on one container and is **not** a production latency.
- Table and index definitions dumped from `main` `50de2ab6` (all numbered migrations plus the staged `person-search-index.sql`); only the tables the queries touch, without triggers.
- Synthetic data: 57,803 persons, records and sort rows; 116,600 credit rows on 15,400 films (57,293 holders, heaviest holder 1,729 credits, deliberately skewed); 4,000 watched films, 2,000 Watchlist films, 6,000 programme shows over 2,000 canonical films, all bound.
- No `ANALYZE` statistics. The measurement scripts are not committed; the plans below identify the query shape.

## Results

| Request (26 rows = one page of 25 plus a probe) | rows returned | rows read | median ms |
| --- | ---: | ---: | ---: |
| name page | 26 | 4,072 | 7.9 |
| name page deep cursor | 26 | 194 | 6.2 |
| name page + director | 26 | 4,297 | 7.7 |
| name page + actor&director | 26 | 4,553 | 7.6 |
| watched filter, order walk | 26 | 4,314 | 7.8 |
| watched filter, set-driven | 26 | 91,750 | 84.9 |
| watchlist filter, set-driven | 26 | 51,798 | 44.2 |
| programme filter, set-driven | 26 | 90,100 | 64.1 |
| programme+watched+watchlist+actor&director | 26 | 181,438 | 119.7 |
| film-count sort (aggregate all credits) | 26 | 404,594 | 101.6 |
| film-count sort, credit holders only | 26 | 231,186 | 61.1 |
| film-count sort + watched filter | 26 | 175,382 | 137.9 |
| watched-count sort (watched set only) | 26 | 114,380 | 59.8 |
| total with role=director | 1 | 67,581 | 83.3 |
| total with watched filter | 1 | 38,477 | 55.6 |
| total people | 1 | 57,803 | 8.5 |
| detail: whole filmography of the heaviest person | 1729 | 7,726 | 32.3 |
| film People block | 8 | 17 | 9.3 |

## Reading of the results

- Name browse and deep keyset pages are cheap (about 0.2k to 4.6k rows), with role filters too: the sort index drives and counters are computed only for page rows.
- A presence filter driven from its film set costs 50k to 90k rows, about 180k when several filters and roles combine. For a dense filter the walk in name order was far cheaper (4.3k) but degenerates when the filter is rare, so the set-driven plan is the bound.
- A film-count sort aggregates every credit: 231k rows over credit holders, 405k with the left join that keeps zero-credit persons. A delivered plan can read holders first and the zero-credit tail by name (not measured as one plan).
- A watched-count sort is bounded by the watched films (114k rows).
- An exact total costs 38k to 68k rows.
- One person's whole filmography (1,729 films) is 7.7k rows; the Film People block is 17 rows.

No persisted counter is justified by these numbers.

## Not proven here

Live D1 latency and billing under concurrency; real distributions; programme rows without a canonical binding; prediction and title hydration; text search combined with filters or count sorts; `EXPLAIN` on the production database.

## Query plans

### name page

```
SCAN s USING COVERING INDEX person_search_sort_order
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
```

### name page deep cursor

```
SEARCH s USING COVERING INDEX person_search_sort_order ((unnamed,sort_key,person_id)>(?,?,?))
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
```

### name page + director

```
SCAN s USING COVERING INDEX person_search_sort_order
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
```

### name page + actor&director

```
SCAN s USING COVERING INDEX person_search_sort_order
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
```

### watched filter, order walk

```
SCAN s USING COVERING INDEX person_search_sort_order
CORRELATED SCALAR SUBQUERY 3
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
```

### watched filter, set-driven

```
CO-ROUTINE k
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
USE TEMP B-TREE FOR ORDER BY
```

### watchlist filter, set-driven

```
CO-ROUTINE k
SCAN f USING COVERING INDEX sqlite_autoindex_watchlist_film_1
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
USE TEMP B-TREE FOR ORDER BY
```

### programme filter, set-driven

```
CO-ROUTINE k
SEARCH e USING COVERING INDEX published_epg_show_by_film (canonical_film_id>?)
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
USE TEMP B-TREE FOR ORDER BY
```

### programme+watched+watchlist+actor&director

```
CO-ROUTINE k
SEARCH e USING COVERING INDEX published_epg_show_by_film (canonical_film_id>?)
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 4
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
CORRELATED SCALAR SUBQUERY 5
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?)
USE TEMP B-TREE FOR ORDER BY
```

### film-count sort (aggregate all credits)

```
MATERIALIZE n
SCAN film_person_credit_record USING COVERING INDEX film_person_credit_record_by_person
USE TEMP B-TREE FOR count(DISTINCT)
SCAN s USING COVERING INDEX person_search_sort_order
SEARCH n USING AUTOMATIC COVERING INDEX (person_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### film-count sort, credit holders only

```
CO-ROUTINE n
SCAN film_person_credit_record USING COVERING INDEX film_person_credit_record_by_person
USE TEMP B-TREE FOR count(DISTINCT)
SCAN n
SEARCH s USING PRIMARY KEY (person_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### film-count sort + watched filter

```
CO-ROUTINE k
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### watched-count sort (watched set only)

```
CO-ROUTINE n
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR GROUP BY
USE TEMP B-TREE FOR count(DISTINCT)
SCAN n
SEARCH s USING PRIMARY KEY (person_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### total with role=director

```
SCAN s USING COVERING INDEX person_search_sort_order
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
```

### total with watched filter

```
CO-ROUTINE (subquery-1)
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN (subquery-1)
```

### total people

```
SCAN person_search_sort USING COVERING INDEX person_search_sort_order
```

### detail: whole filmography of the heaviest person

```
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_film_1 (id=?)
SEARCH m USING INDEX sqlite_autoindex_film_metadata_1 (film_id=?) LEFT-JOIN
SEARCH w USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?) LEFT-JOIN
SEARCH wl USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?) LEFT-JOIN
CORRELATED SCALAR SUBQUERY 1
SEARCH e USING COVERING INDEX published_epg_show_by_film (canonical_film_id=? AND programme_run_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### film People block

```
SEARCH c USING INDEX film_person_credit_record_by_film (film_id=?)
SEARCH s USING PRIMARY KEY (person_id=?) LEFT-JOIN
SEARCH p USING INDEX person_portrait_source_by_person (person_id=?) LEFT-JOIN
```
