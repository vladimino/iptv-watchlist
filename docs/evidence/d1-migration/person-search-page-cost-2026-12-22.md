# Person search index operator: rows read per call (22 Dec 2026)

Offline measurement. No production read or write.

## Cause

On 22 Dec 2026 the second `apply` call of the production backfill answered `409 read_failed`, `failureClass: overloaded` (the first succeeded). Every page plan read the planner's global pins twice (a count of `person`, a count of `person_record` and a sum over the Person revisions), and `apply` plans each page twice. `parity` also counted `person` on every call.

## Method

Local D1 (wrangler platform proxy), `meta.rows_read` summed over every statement of a call. Scratch database: real migration chain plus the staged index schema, 241 102 synthetic Persons with one record, one name and one revision each, 15 synthetic term rows and a sort row for all but the first 2 000. `limit` 50. The `apply` rows are the first page (units absent, then present).

## Result

| Call | Before | After |
| --- | --- | --- |
| `dry_run`, 1 page | 1 447 846 | 1 244 |
| `apply`, 1 page with writes | 2 897 586 | 4 352 |
| `apply`, 1 page with nothing to write | 2 896 377 | 3 143 |
| `parity`, call that starts a pass | 243 001 | 243 001 |
| `parity`, continued, 1 page | 242 651 | 1 549 |
| `parity`, continued, 20 pages | 271 512 | 30 410 |
| `parity`, settle and stray count (4 823 ranges) | 5 540 660 | 5 299 558 |

## Limits

Real units hold more rows than the synthetic ones, so real pages and the stray count cost more. The settle and stray count stay whole-catalog reads; their duration on production D1 is not measured. `open_marker` was not measured: it settles, counts strays and asserts the global sums and the structure in one batch.
