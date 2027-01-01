# Person page addresses: rows read on a cold cast answer (AIR-1319), 1 January 2027

Read only: Worker Logs (`d1_cost`, `user_read_refused`), D1 query analytics and bounded production `SELECT`s over 1,000 actor Persons. No write.

## Incident

Between 10:29:04 and 10:29:16 UTC the Worker answered 12 user reads with 503 (`window_limit`). Cold `/api/programme` requests read up to 777,979 rows (2.3 s of SQL), 557,280 of them under the label `select:person_record`.

## Mechanism

A `d1_cost` label is `<verb>:<first table in the statement text>`. `select:person_record` covers the three statements of `src/person-path.js` (Person page addresses, AIR-1317): numbers with the original name, records of Persons without a number, and the Latin name. They run for every credited Person on every cast answer, and the numbers statement derived each original name from the aliases although `person_display_name` already holds it. `select:canonical_revision` covers the cast name facts, the stored holder names and the Person revision read.

## Measured, 1,000 actor Persons (all with a current stored name)

| Numbers statement | Rows read | SQL ms |
| --- | --- | --- |
| before | 24,456 | 90 |
| stored original name | 16,814 | 29 |
| stored original name and joined holder rule | 13,343 | 21 |

The stored original name gave the same value and holder as the derivation for all 1,000. The joined holder rule is compared with `holderSql` in `tests/person-page-route.mjs`.

## Not changed

397 of the 1,000 have a non-Latin original name; the Latin name read for them took 10,528 rows (54 ms). Reducing it needs the Latin name stored or a different read shape.

Not proven: the effect on a whole cold request, and that the change alone removes `window_limit`. Query analytics is sampled and did not show the facts statement, so the absence of live name derivation in the incident rests on 1,000 of 1,000 sampled actors having a current row and the earlier comparison.
