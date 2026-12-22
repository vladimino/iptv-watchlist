# AIR-1001: Person catalog query feasibility (offline, 22 December 2026)

Offline measurement only; no production call. It supports [ADR 0271](../../adr/0271-person-catalog-public-read-contract-and-person-pages.md) (Accepted 2026-12-22).

## Method

- Local D1 through `miniflare` 5.20261012.1-beta (workerd SQLite). `rows_read` is the D1 result metadata; time is the median of 7 runs on one container and is **not** a production latency.
- Table and index definitions dumped from `main` `50de2ab6` (all numbered migrations plus the staged `person-search-index.sql`); only the tables the queries touch, without triggers.
- Synthetic data: 57,803 persons, records and sort rows (1% unnamed); 116,600 credit rows on 15,400 films (57,293 holders, heaviest holder 1,729 credits, deliberately skewed); 4,000 watched and 8,000 rating facts, 2,000 Watchlist films; 4,800 programme shows (under the reader's 5,000-row request cap) over 2,000 canonical films in each of four retained runs, the current one spread over the product window [now − 72 h, now + 24 h).
- "Watched" is a `true` watched fact or a stored rating; every list excludes unnamed Persons.
- The programme set uses the selection of the availability window reader's driver (pinned run, start window, order, `LIMIT 5001`), without its marker subqueries, guarded snapshot or runtime join; its identity resolution and `filmAvailability` evaluation in the Worker are not measured. The programme-filtered queries take the resulting film ids as a `json_each` argument, here all 2,000.
- No `ANALYZE` statistics. The measurement scripts are not committed; the plans below identify the query shape.

## Results

| Request (26 rows = one page of 25 plus a probe) | rows returned | rows read | median ms |
| --- | ---: | ---: | ---: |
| name page | 26 | 4,649 | 7.6 |
| name page deep cursor | 26 | 213 | 6 |
| name page + director | 26 | 4,890 | 7.5 |
| name page + actor and director | 26 | 5,164 | 8.8 |
| watched filter, set-driven page | 26 | 191,548 | 137.2 |
| watchlist filter, set-driven page | 26 | 52,616 | 46.7 |
| programme filter, set-driven page (film ids already read) | 26 | 53,216 | 47.5 |
| all three filters + actor and director, page | 26 | 123,354 | 104.3 |
| film-count sort page | 26 | 402,287 | 99.7 |
| film-count sort page + all filters + roles | 26 | 278,665 | 123.5 |
| watched-count sort page, descending, with zero tail | 26 | 431,123 | 143.2 |
| watched-count sort page, ascending | 26 | 431,123 | 140.8 |
| watched-count sort page + all filters + roles | 26 | 321,279 | 168.7 |
| total, no filter | 1 | 57,226 | 6.9 |
| total, role=director | 1 | 66,904 | 80.8 |
| total, watched filter | 1 | 140,874 | 133.7 |
| total, programme filter | 1 | 32,077 | 44.7 |
| total, all three filters + actor and director | 1 | 87,087 | 89.8 |
| programme window driver selection, 4,800 shows per run, 4 retained runs | 2000 | 9,601 | 19.2 |
| detail: whole filmography of the heaviest person | 1729 | 8,317 | 27.5 |
| film People block | 8 | 17 | 5.4 |

## Reading of the results

A first page of a non-text query also returns the total, so the two rows add.

- Name browse and deep keyset pages are cheap (about 0.2k to 5.2k rows) plus a total of 57k to 67k.
- A presence filter driven from its film set costs about 53k (Watchlist, programme) to 192k rows (watched or rated, the densest set), plus a total of 32k to 141k.
- A count sort is a full sort including the zero tail: 402k for films and 431k for watched films in either direction. With the total (57k) the costliest measured first page is about 488k rows. With all filters and roles the film-count sort reads 279k and the watched-count sort 321k, plus 87k.
- The programme window selection reads 9,601 rows with four retained runs. A window above 5,000 show rows is truncated by the existing reader and is then incomplete; that case is not measured.
- One person's whole filmography (1,729 films) is 8.3k rows; the Film People block is 17 rows.

No persisted counter is justified by these numbers.

## Not proven here

Live D1 latency and billing under concurrency; real distributions; the identity resolution, row cap and statement budget of the availability window reader on a production window; programme rows without a canonical binding; prediction and title hydration; the Film detail credits section at the 200-per-role bound; text search combined with filters or count sorts; `EXPLAIN` on the production database.

## Query plans

### name page

```
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
```

### name page deep cursor

```
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=? AND (sort_key,person_id)>(?,?))
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
```

### name page + director

```
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
```

### name page + actor and director

```
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
```

### watched filter, set-driven page

```
CO-ROUTINE k
CO-ROUTINE f
SCAN personal_fact USING INDEX sqlite_autoindex_personal_fact_1
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### watchlist filter, set-driven page

```
CO-ROUTINE k
SCAN watchlist_film USING COVERING INDEX sqlite_autoindex_watchlist_film_1
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### programme filter, set-driven page (film ids already read)

```
CO-ROUTINE k
SCAN json_each VIRTUAL TABLE INDEX 1:
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### all three filters + actor and director, page

```
CO-ROUTINE k
SCAN json_each VIRTUAL TABLE INDEX 1:
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 8
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?)
SEARCH c EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 6
SEARCH x USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
CORRELATED SCALAR SUBQUERY 1
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x EXISTS USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
USE TEMP B-TREE FOR ORDER BY
```

### film-count sort page

```
MATERIALIZE n
SCAN film_person_credit_record USING COVERING INDEX film_person_credit_record_by_person
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH n USING AUTOMATIC COVERING INDEX (person_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### film-count sort page + all filters + roles

```
MATERIALIZE n
SCAN film_person_credit_record USING COVERING INDEX film_person_credit_record_by_person
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH s USING PRIMARY KEY (person_id=?)
LIST SUBQUERY 8
SCAN json_each VIRTUAL TABLE INDEX 1:
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
CORRELATED SCALAR SUBQUERY 4
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?)
SEARCH c EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 2
SEARCH x USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH n USING AUTOMATIC COVERING INDEX (person_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### watched-count sort page, descending, with zero tail

```
MATERIALIZE n
CO-ROUTINE f
SCAN personal_fact USING INDEX sqlite_autoindex_personal_fact_1
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR GROUP BY
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH n USING AUTOMATIC COVERING INDEX (person_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### watched-count sort page, ascending

```
MATERIALIZE n
CO-ROUTINE f
SCAN personal_fact USING INDEX sqlite_autoindex_personal_fact_1
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR GROUP BY
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH n USING AUTOMATIC COVERING INDEX (person_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### watched-count sort page + all filters + roles

```
MATERIALIZE n
CO-ROUTINE f
SCAN personal_fact USING INDEX sqlite_autoindex_personal_fact_1
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR GROUP BY
USE TEMP B-TREE FOR count(DISTINCT)
SEARCH s USING PRIMARY KEY (person_id=?)
LIST SUBQUERY 9
SCAN json_each VIRTUAL TABLE INDEX 1:
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
CORRELATED SCALAR SUBQUERY 5
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?)
SEARCH c EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
SEARCH x USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH n USING AUTOMATIC COVERING INDEX (person_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### total, no filter

```
SEARCH person_search_sort USING COVERING INDEX person_search_sort_order (unnamed=?)
```

### total, role=director

```
SEARCH s USING COVERING INDEX person_search_sort_order (unnamed=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
```

### total, watched filter

```
CO-ROUTINE k
CO-ROUTINE f
SCAN personal_fact USING INDEX sqlite_autoindex_personal_fact_1
SCAN f
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
```

### total, programme filter

```
CO-ROUTINE k
SCAN json_each VIRTUAL TABLE INDEX 1:
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
```

### total, all three filters + actor and director

```
CO-ROUTINE k
SCAN json_each VIRTUAL TABLE INDEX 1:
SEARCH c USING INDEX film_person_credit_record_by_rank (film_id=?)
USE TEMP B-TREE FOR DISTINCT
SCAN k
SEARCH s USING PRIMARY KEY (person_id=?)
CORRELATED SCALAR SUBQUERY 5
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH x USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?)
SEARCH c EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
CORRELATED SCALAR SUBQUERY 3
SEARCH x USING INDEX sqlite_autoindex_personal_fact_1 (film_id=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
SEARCH r EXISTS USING COVERING INDEX film_person_credit_record_by_person (person_id=? AND role=?)
```

### programme window driver selection, 4,800 shows per run, 4 retained runs

```
CO-ROUTINE sel
SEARCH published_epg_show USING INDEX published_epg_show_by_generation (programme_run_id=? AND start_ms>? AND start_ms<?)
USE TEMP B-TREE FOR LAST 2 TERMS OF ORDER BY
SCAN sel
USE TEMP B-TREE FOR DISTINCT
```

### detail: whole filmography of the heaviest person

```
SEARCH c USING COVERING INDEX film_person_credit_record_by_person (person_id=?)
SEARCH f USING INDEX sqlite_autoindex_film_1 (id=?)
SEARCH m USING INDEX sqlite_autoindex_film_metadata_1 (film_id=?) LEFT-JOIN
SEARCH w USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?) LEFT-JOIN
SEARCH r USING INDEX sqlite_autoindex_personal_fact_1 (film_id=? AND kind=?) LEFT-JOIN
SEARCH wl USING COVERING INDEX sqlite_autoindex_watchlist_film_1 (film_id=?) LEFT-JOIN
USE TEMP B-TREE FOR ORDER BY
```

### film People block

```
SEARCH c USING INDEX film_person_credit_record_by_film (film_id=?)
SEARCH s USING PRIMARY KEY (person_id=?) LEFT-JOIN
SEARCH p USING INDEX person_portrait_source_by_person (person_id=?) LEFT-JOIN
```
