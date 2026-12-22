# AIR-854: cost of the by-film availability relations (offline evidence, 22 Dec 2026)

Captured 22 Dec 2026 (UTC). Level L0: a disposable local workerd D1 built from the migration chain, with synthetic rows. No production read or write, no schema apply or new migration, no flag, Task or Access change, no EPG, Discovery or Predictions run.

Scope: gate X3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), card [AIR-854](https://trello.com/c/51Sc4iLe). Contract: [selection planner](../../reference/data/film-prediction-selection.md) and [availability](../../reference/domain/film-availability.md). It is not an acceptance of X3 and not a production measurement.

## Method

`node scripts/air-854-availability-providers-workerd.mjs` builds the database, copies it into a local D1 and reads `meta.rows_read` and `meta.duration` of each statement. The database has no `sqlite_stat1`, as production has none. Shape: 15,400 current Films, 1,500 redirects (one in five a second hop), five stored generations of 19,200 rows (290 sealed, the rest Discovery) over about 7,100 Films, about 14,150 rows of a generation inside the 96-hour window. The planner runs with the real admission relation, except that a labelled stand-in clears the content policy for every Film. No Film has a prediction yet, so the per-Film lookups of stored predictions find nothing and cost less than they will.

## The relations

| Statement, pinned run only | Rows returned | `rows_read` | ms |
| --- | --- | --- | --- |
| Hot walk, every Hot Film | 7,081 | 143,747 | 104 |
| Hot lookup, one Hot Film | 1 | 53 | 1 |
| Hot lookup, a Film with no show | 0 | 4 | 0 |
| Start walk, first 100 | 100 | 844 | 4 |
| Start walk, to the end | 2,429 | 52,681 | 55 |
| Start lookup, one Film | 0 | 14 | 0 |
| The start **walk** used as a lookup of one Film | 0 | 52,681 | 40 |

| Statement, with the Finds rows of the last replayed run | Rows returned | `rows_read` | ms |
| --- | --- | --- | --- |
| Hot walk, every Hot Film | 7,081 | 545,771 | 464 |
| Hot lookup, one Hot Film | 1 | 1,583 | 3 |
| Hot lookup, a Film with no show | 0 | 5 | 0 |
| Start walk, first 100 | 100 | 2,977 | 5 |
| Start walk, to the end | 3,759 | 264,963 | 232 |
| Start lookup, one Film | 0 | 336 | 0 |
| The start **walk** used as a lookup of one Film | 0 | 261,204 | 251 |

| Other reads | Rows or statements | `rows_read` | ms |
| --- | --- | --- | --- |
| State read before a selection (statements) | 6 | 2,064 | 2 |
| Audit of every row (optional) | 1 | 61,405 | 58 |

## The planner

| Manifest of 100 Films | Statements | `rows_read` | ms |
| --- | --- | --- | --- |
| No availability relation | 1 | 2,300 | 5 |
| Start only | 1 | 4,796 | 10 |
| Hot and start, filled from Hot | 1 | 721,385 | 489 |
| Hot and start, every Hot Film excluded, filled behind Hot | 3 | 789,170 | 616 |
| Hot and start with the carried Finds rows, filled from Hot | 1 | 2,183,146 | 2162 |

The largest statement has 26,116 bytes and at most 8 binds.

## Reading

- **Hot reads the whole window in every statement.** Its order starts with each Film's latest start, which no index holds, so the pass is inherent to computing it. Each Hot Film is then joined with its facts before the page is cut. That is about 0.7 million rows and half a second for one batch.
- **A page of known starts stops early** and does not grow with the run. A walk that reaches past the window also steps over the window's index entries, one row each.
- **The lookup form is what makes the joins affordable.** One lookup in the walk form reads the run; the planner makes several for every returned Film.
- **The carried Finds rows cost about three times more**, for the time between a publication and the end of its Discovery replay.
- **No new index is needed** for these costs. An index cannot remove the Hot pass; only a stored per-Film value could, and ADR 0245 keeps no such copy.
