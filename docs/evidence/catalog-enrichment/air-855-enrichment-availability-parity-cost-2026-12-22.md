# AIR-855: parity and cost of the by-film availability fact of the Enrichment priority (offline evidence, 22 Dec 2026)

Captured 22 Dec 2026 (UTC). Level L0: scratch SQLite and a disposable local workerd D1 built from the migration chain, with synthetic rows. No production read or write, no schema apply or new migration, no flag, Task or Access change, no EPG, Discovery or Enrichment run.

Scope: node E5c of [ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), card [AIR-855](https://trello.com/c/aUsOSDXV). Contract: [availability](../../reference/domain/film-availability.md) and [Catalog Enrichment](../../reference/domain/catalog-enrichment.md). It is not a cutover, and it is not a production measurement.

## Parity against the running read

`node tests/catalog-enrichment-availability.mjs` gives the same database to the running `relevanceFacts` and to the dormant `availabilityPriorityFacts`. The publication is written by the real publisher with the real binding. `true` and unknown are `live`; `false` is `background` when the Film also has no personal fact.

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
