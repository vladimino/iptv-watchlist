# AIR-855: parity and cost of the by-film availability fact of the Enrichment priority (offline evidence, 22 Dec 2026)

Captured 22 Dec 2026 (UTC). Level L0: scratch SQLite and a disposable local workerd D1 built from the migration chain, with synthetic rows. No production read or write, no schema apply or new migration, no flag, Task or Access change, no EPG, Discovery or Enrichment run.

Scope: node E5c of [ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), card [AIR-855](https://trello.com/c/aUsOSDXV). Contract: [availability](../../reference/domain/film-availability.md) and [Catalog Enrichment](../../reference/domain/catalog-enrichment.md). It is not a cutover, and it is not a production measurement.

## Parity against the running read

At the time of this capture, `node tests/catalog-enrichment-availability.mjs` gave the same database to the then running member-keyed `relevanceFacts` and to the then dormant `availabilityPriorityFacts` ("running read" and "by film" below; the test now checks the switched read only). The publication is written by the real publisher with the real binding. `true` and unknown are `live`; `false` is `background` when the Film also has no personal fact.

| Facts | Running read | By film | Why |
| --- | --- | --- | --- |
| A sealed Film with a known show | false | true | The running read compares `film.id` with the published document id, which is a Letterboxd id, so it never matches |
| A Film with only a Discovery slot | false | true | A slot is a known show; it is never a member (ADR 0248 decision 4) |
| A member with no show | false | false | Membership is not an input |
| A member with no show, member key set to a `film.id` by hand | true | false | The same rule; only older test fixtures have such keys |
| No show, complete coverage, replay finished | false | false | Equal |
| Unbound, stale or reference-less rows and no valid show | false | unknown | Incomplete coverage is not an absence (ADR 0248 decisions 6 and 7) |
| Conflicting or untrusted claim, second holder, redirect cycle, unknown Film | false | unknown | A refused identity is not an absence |
| A valid show beside incomplete coverage | false | true | A known positive stays positive |
| A redirected Film, one or two hops | false | true | It answers with the shows of its survivor |
| The valid show lies behind the row cap | false | unknown | A cap is not an absence |
| Marker missing, held, `r2` or unreadable | unknown | unknown | Equal |
| Show rows or the canonical Film domain unreadable | false | unknown | A failed read is not an absence |
| The pin moves during the read | one generation or the other | unknown for the whole pick | One pick is judged on one generation |
| Discovery has not finished its replay of the pinned run | false | unknown for every Film | Discovery may still assign a slot (ADR 0267) |

The first row is a defect of the running read, established from the code and from the real publisher in the test, not from a production read: whenever the published generation is readable, availability is `false` for every Film. A Film with a show and no personal fact is therefore `background` today, although [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-scope-retirement.md) makes it `live`.

## Cost

`node scripts/air-855-enrichment-availability-workerd.mjs` reads `meta.rows_read` and `meta.duration` of each statement. The database has no `sqlite_stat1`, as production has none. Shape: 15,400 current Films, 1,500 redirects (one in five a second hop), five stored generations of 19,200 rows (1,900 sealed, the rest Discovery) over about 7,300 Films. Half of the Films of a pick have a show.

| Films in the pick | Today: statements | Today: `rows_read` | By film: statements | Round trips | By film: `rows_read` | ms |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 2 | 6 | 11 | 11 | 2,188 | 4 |
| 12 | 2 | 28 | 11 | 11 | 8,192 | 8 |
| 50 | 2 | 104 | 23 | 11 | 28,475 | 33 |
| 100 | 2 | 204 | 45 | 21 | 56,906 | 52 |
| 300 | 2 | 604 | 133 | 61 | 170,820 | 150 |
| 500 | 2 | 1,004 | 221 | 101 | 284,668 | 249 |
| 300, replay not finished | | | 1 | 1 | 2 | 0 |

All relevance facts of a pick together take 7 statements today, and 7,504 rows for 500 Films. No statement wrote a row.

| Films in one reader call | Statements | `rows_read` | Largest statement with its binds, bytes |
| --- | --- | --- | --- |
| 12 | 10 | 8,190 | 48,035 |
| 25 | 14 | 15,263 | 96,511 |
| 50 | 22 | 28,473 | 186,568 |
| 75 | 38 | 33,716 | 212,414 |
| 100 | 38 | 54,852 | 366,483 |

## Reading

- **A page of 50 Films stays inside the reader's budget** of 40 statements. 75 and 100 Films come within two statements of it.
- **For a pick of 300 Films the fact takes about 280 times the rows and 65 times the statements of today's read.** In a page of 50 Films, 22,651 of the 28,475 rows belong to the one snapshot statement (the show rows and the identity checks of every Film), 3,774 to the 16 statements of the identity capture, and 2,036 to the schema probe.
- **The pick repeats before every Film of a drain.** It reads about 50 Films from each of up to ten index ranges, so it can hold some hundreds, and every 50 Films cost 22 more statements. A drain hands over at 5,000 statements and estimates 150 for a Film, so a pick of 300 such Films would nearly halve the Films of a run. The cost follows the Films that have no personal fact, because only their class depends on availability.
- **No new index is needed.** The rows are reached by the existing indexes.

## The switch: cost per pick with only the dependent Films asked (22 Dec 2026, offline)

The drain now asks `availabilityPriorityFacts` only for the Films whose class depends on the fact (universal: `personal` false). The same script measures the whole `relevanceFacts` of one pick before and after, with none, half and all of the Films of the pick on the Watchlist. "Before" is the drain module of the commit before the switch:

```
git show <commit before the switch>:src/catalog-enrichment-drain.js > src/air-855-before.tmp.js
AIR855_BEFORE=../src/air-855-before.tmp.js node scripts/air-855-enrichment-availability-workerd.mjs
```

Same synthetic catalog and level L0 as above. Statements count every statement of a batch, as the drain's own statement budget does.

| Films in the pick | Films asked | Statements before / after | `rows_read` before / after | ms before / after |
| --- | --- | --- | --- | --- |
| 1 | 1 | 7 / 16 | 19 / 2,211 | 0 / 13 |
| 12 | 12 | 7 / 16 | 184 / 8,358 | 2 / 22 |
| 50 | 50 | 7 / 28 | 754 / 29,135 | 0 / 37 |
| 50 | 25 | 7 / 20 | 779 / 15,707 | 1 / 21 |
| 100 | 100 | 7 / 50 | 1,504 / 58,226 | 1 / 82 |
| 300 | 300 | 7 / 138 | 4,504 / 174,780 | 3 / 305 |
| 300 | 150 | 7 / 72 | 4,654 / 88,025 | 4 / 183 |
| 500 | 500 | 7 / 226 | 7,504 / 291,268 | 4 / 369 |
| 500 | 250 | 7 / 116 | 7,754 / 146,643 | 4 / 200 |
| any | 0 | 7 / 5 | 20 to 8,004 / 14 to 7,000 | |

Reading:

- **The cost follows the number of asked Films,** about 22 statements and 28,000 rows for each 50. With none asked a pick is cheaper than before.
- **A pick runs before every Film step** of a drain, and a drain hands over at 5,000 statements. Counting the facts of the pick alone, the ceiling of picks in one run is about 710 before the switch, 178 with 50 asked Films, 36 with 300 and 22 with 500. These are upper bounds: the statements of the other reads of a pick and of the Film work are not in them.
- **The number of dependent Films in a production pick is not known.** No production read was made. A small dependent set costs little; a backlog of hundreds of due Films without a personal fact would sharply reduce the Films a run can work. A pick can hold at most about 500 distinct Films (50 from each of ten index ranges).
- While the Discovery replay of the pinned run is unfinished the read is one statement and no Film is `background`.

## The lazy pick (23 Dec 2026, offline)

The table above classifies every Film of a pick. The drain reads only heads, so it asks in due order (12 dependent Films, then pages of 50) and stops when it has them. Since [ADR 0280](../../adr/0280-films-without-core-are-served-first.md) a class has three heads, one for each kind of Film: the core stream's, the window's that lack core, and the others. A kind whose two classes are both found is passed over. `node tests/catalog-enrichment-availability.mjs` compares what the drain takes from a pick with the whole classification over several layouts, both flag states, two window sizes, skipped Films and the catch-up order. Same script, catalog and level L0; "whole" is the classification of the previous section, the order of the synthetic pick stands for its due order, and "three kinds" gives runs of seven Films to each kind in turn.

| Films in the pick | Mix | Statements before / whole / lazy one kind / lazy three kinds | `rows_read`, the same order |
| --- | --- | --- | --- |
| 50 | none personal | 7 / 28 / 16 / 26 | 754 / 29,135 / 8,852 / 19,000 |
| 100 | none personal | 7 / 50 / 16 / 30 | 1,504 / 58,226 / 9,502 / 29,902 |
| 300 | none personal | 7 / 138 / 16 / 38 | 4,504 / 174,780 / 12,102 / 40,531 |
| 500 | none personal | 7 / 226 / 16 / 38 | 7,504 / 291,268 / 14,702 / 43,131 |
| 50 | half personal | 7 / 20 / 16 / 16 | 779 / 15,707 / 8,760 / 8,760 |
| 300 | half personal | 7 / 72 / 16 / 16 | 4,654 / 88,025 / 12,135 / 12,135 |
| 500 | half personal | 7 / 116 / 16 / 16 | 7,754 / 146,643 / 14,835 / 14,835 |
| 500 | all personal | 7 / 5 / 5 / 5 | 8,004 / 7,000 / 7,000 / 7,000 |

Worst case, a pick with no Film of one class (no personal Film, and every Film or no Film with a show): the whole pick must be read.

| Films in the pick | Statements, every / no Film with a show | `rows_read`, every / no Film with a show |
| --- | --- | --- |
| 50 | 38 / 38 | 27,630 / 26,638 |
| 100 | 60 / 60 | 57,302 / 55,259 |
| 300 | 148 / 148 | 176,043 / 169,779 |
| 500 | 236 / 236 | 294,809 / 284,302 |

A pick whose three kinds each have both classes near their head costs at most 38 statements in these rows, which by the facts of the pick alone is a ceiling of about 130 picks in one run (710 before the switch); the 500-Film worst case is about 21. How often a kind of a production pick lacks one class is not known. A universal pick can also hold the core stream's Films beside the window, so it can be larger than before ADR 0280.
