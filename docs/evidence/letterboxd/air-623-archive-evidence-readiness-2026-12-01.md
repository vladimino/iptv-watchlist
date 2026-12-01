# AIR-623: archive evidence readiness (live gate and request budget)

**Date:** 2026-12-01 (UTC). **Source:** read-only D1 `SELECT`s on database `iptv` through the Cloudflare D1 connector (`rows_written` 0, `changed_db` false on every call) and `node tests/identity-work-archive-evidence.mjs` on the sqlite D1 stand-in. No writer, flag, Task, Access, import or migration was touched.

## Evidence gate

| Observation | Value |
| --- | --- |
| `letterboxd_admission_authority` | mode `d1`, generation 2 |
| Live `asserts same_work` `letterboxd_rated_archive` `page_check` rows | 0 |
| Reconstruction rows of the same route | 5 (not qualifying) |

The gate is **BLOCKED**: there is no qualifying live row to confirm or contradict a candidate. The natural trigger is the next ordinary rated-archive page check; it was not run by hand.

## Real archive size

`film_rated_admission` holds 742 rows in 36 archives. The largest archive has 703 codes, the average is 20.6 per archive. A verified candidate has one admission row, so 703 is the largest verified set one archive page can ask about today. The Ratings candidate document itself is not stored in `ratings_document` at this marker (only `documents-manifest.json`, 140 bytes), so the admission count is the size basis.

## Request budget (worst case for the largest archive)

Fixture: 703 codes, every code with a live row, every code with its own admission film id, `maxBinds` 100.

| Measure | Value |
| --- | --- |
| D1 queries | 60 (live 15, rest reconstruction, withdrawal, redirect and movie chunks) |
| Request budget | 800 (1000 D1 queries per invocation on Workers Paid minus a 200 reserve for the Limbo lanes, admission proof and registry reads of the same request) |
| Rows returned | 1392 |
| Largest bound list | 3351 bytes (statement limit 100 KB; own cap 32 KiB) |
| Total bound list bytes | 81 191 |
| Rows written | 0 |

Limits checked on 2026-12-01 against the Cloudflare documentation: D1 queries per Worker invocation 1000 on Workers Paid (the Workers limits page lists 10 000 subrequests by default since February 2026; the stricter D1 figure is used), 100 bound parameters, 100 KB statement, 2 MB row, 50 MB result. An exhausted budget returns `unreadable` with reason `budget`; the verdict then keeps the stored admission and never reports "no evidence".
