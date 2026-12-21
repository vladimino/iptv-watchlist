# AIR-965: receipt writes retained, operation-key probe scans the catalog once

19 Dec 2026. Read-only Analytics and Insights for production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`), window 18 Dec 2026 00:00–24:00 UTC. Offline caller mapping and `EXPLAIN QUERY PLAN` on a scratch database built from `migrations/` through schema 83. No production SQL, write, sync, model, TMDB, Discovery, retry, lease, flag, Task, Access, migration or cutover. Billing was not called. Figures are sampled Analytics / Insights estimates, not billed totals.

Related: [AIR-965](https://trello.com/c/fqt4Ff9l), [AIR-946](https://trello.com/c/HMHo39uc). Code baseline `origin/main` `7f4952d0`.

## Writes: retain

On 18 Dec the receipt and fence families named by the card match necessary protocol work, not no-op starts:

| Statement | Executions | Rows written |
|---|---:|---:|
| keyed `INSERT INTO canonical_write_receipt (... operation_key)` | 26,354 | 158,124 |
| applied `UPDATE canonical_write_receipt SET state='applied' ...` | 27,336 | 109,143 |
| marker fence `INSERT INTO film_person_cas ... film_person_authority ...` | 59,298 | 59,298 |

158,124 + 109,143 + 59,298 = 326,565, the card total. The keyed insert writes 6 rows per execution (the receipt row and its indexes). The applied update writes about 4. Unkeyed receipt inserts and non-applied receipt updates were below the day's top write families.

Callers already refuse a receipt when the planned content is unchanged: `applyFilmFacts`, metadata/localization producers, Person adapters, rated/discovery admission, identity evidence, and Catalog Enrichment `runUnit` return `noop` / `none` before `receiptedWrite`. ADR 0119 still requires a pending receipt before the canonical commit and an atomic applied mark in the writer batch. Combining those batches, dropping the fence, or treating a duplicate command as a no-op would change recovery. Person credit writers, Search and aggregate SQL were not changed.

Open PRs at inspection (#1701, #1700, #1698, #1647, #1228, #1226, #1225, #1219) did not edit `src/canonical-receipts.js` or the receipt CAS protocol. AIR-764 remains the Person cutover owner; this slice does not retire credit writers.

## Probe: one catalog scan

The 24.13M-read family is `operationKeyStatus` in `src/canonical-receipts.js`: 7,937 executions, 24,128,480 rows read (about 3,040 rows each). The scratch catalog has 1,012 `sqlite_master` rows. The previous statement ran three `COUNT(*)` subqueries, and `EXPLAIN QUERY PLAN` showed three `SCAN sqlite_master` steps. 7,937 × 3 × 1,012 = 24,128,532, matching the sampled reads.

Positive `ready` answers were already reused inside an existing `gateReuse` (`assertOperationKeyReady`). Remaining executions are first probes, TTL expiry, and callers without that scope. Those starts stay. The redundant work was the two extra catalog scans inside each necessary probe.

The replacement statement reads `schema_contract.version` and one `json_group_array` of the four named objects (`canonical_write_receipt`, the two operation-key indexes, the immutable-key trigger). Plan: one `SCAN sqlite_master`. Classification is unchanged: `ready` only at version ≥ 39 with the `operation_key` column and all four objects; `absent` only below 39 with none of them; anything else `invalid`; an unreadable catalog throws `film_person_unavailable`. Absence is still not reused.

`receiptsStatus` remains a separate one-scan probe (7,464 executions, 7,575,960 rows read). It was not rewritten here.

Offline statement plans are not billed rows. Production effect is for a later natural window after deploy.

## Tests

`tests/air-965-receipt-probe.mjs` pins the previous three-scan plan, the new one-scan plan, and ready / absent / partial / missing index / leftover object / unreadable / malformed JSON. Existing receipt lifecycle tests cover replay, lost response, concurrent key attempts, stale fence, an existing receipt and a changed write.
