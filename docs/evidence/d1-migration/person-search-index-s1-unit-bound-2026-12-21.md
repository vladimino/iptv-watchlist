# AIR-982 S1: Person search index unit bound and query plans (21 Dec 2026)

**Scope.** [ADR 0270](../../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 3, slice S1. Offline only: the real numbered chain (through 0091) plus `migrations/staged/person-search-index.sql` on a scratch sqlite3 3.45.1 (the D1 stand-in of `tests/d1-standin.mjs`, one transaction per batch, more than 100 bound parameters refused). No production read or write, no schema apply. Local timings say nothing about D1 latency.

**Method.** `tests/person-search-index-unit-batch.mjs` executes the unit replace as ONE batch and measures it with `measureStatements`. Reproduce with `node tests/person-search-index-unit-batch.mjs` (prints one `UNIT` line per scenario and a `FALLBACK` line).

## Result: the 64-name cap fits one fenced batch and is not lowered

| Unit | Rows | Statements | Encoded bytes | Largest row (bytes) |
| --- | --- | --- | --- | --- |
| Contract formula 64 x (1 + 118 + 20) + 1 (synthesized), 1-byte characters, 32-character id | 8 897 | 448 | 715 284 | 1 636 |
| Same, 2-byte (Cyrillic) | 8 897 | 448 | 763 660 | 2 134 |
| Same, 4-byte characters in every term | 8 897 | 448 | 860 412 | 3 130 |
| Same replacing a previous maximum unit (8 896 rows deleted, 8 896 inserted) | 8 897 | 448 | 763 660 | 2 134 |
| Largest unit the builder can produce (64 names of one 120-character word), 3-byte | 7 681 | 387 | 658 479 | 1 592 |
| Same, 4-byte | 7 681 | 387 | 696 615 | 1 769 |

* Every statement carries at most 100 bound parameters and 419 bytes of SQL; the largest row is far below the 2 000 000-byte row limit. Statements: 448 plus the writer's 60-statement reserve is below the repository's 950-statement whole-set reference.
* **The 8 897 formula is not reachable.** A name of 120 characters with `w` words has `122 - 2w` rows at most, so one long word (`1 + 118 + 1 = 120`) is the maximum and a unit is at most 64 x 120 + 1 = 7 681 rows. The contract bound stays the design limit; the builder constants expose both (`PERSON_SEARCH_UNIT_ROW_BOUND`, `PERSON_SEARCH_REACHABLE_UNIT_ROWS`).
* **Headroom.** The largest cap that fits 950 statements and 1 000 000 bytes (with the writer reserve, minted ids) is 75 names; the cap is 64.
* **Finding for S2.** The Person id is bound on every term row. With a minted id (`person:h/` + 24 hex, 32 characters) every scenario above fits the 1 000 000-byte reference; with the longest key-shaped legacy id (`person:director/` + a 100-character slug, 116 characters) the 8 897-row unit is 1 502 277 bytes and the 7 681-row builder unit 1 296 168 to 1 334 304 bytes, above the repository reference. That figure is a project reference, not a provider limit (the provider bounds each statement and row), so the cap is unchanged; S2 must justify its composed fenced batch for such ids.

## D1 query plans (EXPLAIN on the real schema, `tests/person-search-index-schema.mjs`)

Exact and prefix name and the short-token driver: `SEARCH person_search_term USING PRIMARY KEY (kind=? AND term=? | term>? AND term<?)`. Trigram driver: `PRIMARY KEY (kind=? AND term=? AND (person_id,name_id)>(?,?))`. Verification and per-Person probes: `COVERING INDEX person_search_term_by_person`. Unit delete: `COVERING INDEX person_search_term_by_person (person_id=?)` and `person_search_sort` `PRIMARY KEY (person_id=?)`. Alphabetical walk: `COVERING INDEX person_search_sort_order` range, browse `SCAN ... USING COVERING INDEX person_search_sort_order` under `LIMIT`; no temporary B-tree anywhere; marker: rowid probe. No scan of the term table.

## Limits and uncertainties

SQLite 3.45.1 plans may differ from D1's SQLite version for the covering/non-covering choice of the delete; the test asserts an indexed `person_id` range either way. Live D1 row-size and statement limits were not re-read from the provider on this date; the figures used are those of the [d1-schema reference](../../reference/data/d1-schema.md) (100 bound parameters, 100 000 bytes SQL, 2 000 000 bytes per string and row).
