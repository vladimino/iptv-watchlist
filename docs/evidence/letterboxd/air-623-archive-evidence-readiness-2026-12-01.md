# AIR-623: archive evidence readiness (live gate, sizes and request budget)

**Date:** 2026-12-01 and 2026-12-02 (UTC). **Source:** read-only D1 `SELECT`s on database `iptv` through the Cloudflare D1 connector (`rows_written` 0, `changed_db` false on every call) and `node tests/identity-work-archive-evidence.mjs` on the sqlite D1 stand-in. No writer, flag, Task, Access, import or migration was touched. This report claims readiness of the inert read only; it does not claim readiness to activate.

## Evidence gate

| Observation | Value |
| --- | --- |
| `letterboxd_admission_authority` | mode `d1`, generation 2 |
| Live `asserts same_work` `letterboxd_rated_archive` `page_check` rows | 0 |
| Reconstruction rows of the same route | 5 (not qualifying) |

The gate is **BLOCKED**: there is no qualifying live row to confirm or contradict a candidate. The natural trigger is the next ordinary rated-archive page check; it was not run by hand.

## Sizes: what is known and what is not

- `film_rated_admission` holds 742 rows in 36 archives; the largest archive has 703, the average is 20.6. This is a **lower-bound proxy** for the verified candidates of an archive, not their count: a verified candidate may have no admission row, which is the case ADR 0234 exists for.
- The candidate documents cannot be counted at this marker. The `d1` import manifest reads `complete: true`, `count: 0`, and `ratings_document` (2 289 rows) holds no `letterboxd/imports/<sha>/rated-candidates.json`. The uncertainty therefore stays open and the bound below is the supported maximum, not an observation.
- Supported bounds: the route reads at most 5 000 admission rows per archive (`LIMIT 5001`), and a candidate document is read only up to 2 MiB. A typical verified entry (`code`, `state`, `reason`, `name`, `year`, `rating`, `chunk`, two timestamps) is about 189 bytes, so a document at the cap holds about 11 096 candidates (a minimal 42-byte entry would allow about 49 900).

## Request budget

Budget: 800 D1 queries per read. It is derived from the provider limit, not from the product: D1 allows 1 000 queries per Worker invocation on Workers Paid ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)); the Workers page lists 10 000 subrequests by default since February 2026 ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#subrequests), [changelog](https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/)), and the stricter D1 figure is used. Other limits used: 100 bound parameters per query, 100 KB per statement, 2 MB per row, 50 MB per result.

**Route reserve (200) is a provisional estimate, not a measurement.** Counted from the code for a request at marker `d1`: the route lookups of the registry and of the document (about 4 queries), the import manifest and the document, each with an authority read and one parts `SELECT` (about 6), one admission `SELECT`, and for an all-lane request the Limbo reads (the observation index is documented at about 40 statements). That is about 60 queries, so 200 leaves roughly three times the estimate. The activation change has to measure the queries of the real route end to end and may change the reserve.

Fixture (offline, `maxBinds` 100): every code has its own surviving Film with its own trusted movie, half of the admissions name a Film that does not exist, every third code has a second live row naming another Film, every fourth code reaches its Film through a redirect. Writes are 0 in every case.

| Codes | D1 queries | Rows returned | Bound lists, bytes (largest list) | Result |
| --- | --- | --- | --- | --- |
| 703 (largest admission archive) | 89 | 3 047 | 113 624 (3 351) | read |
| 5 000 (admission cap) | 609 | 21 667 | 820 695 (3 351) | read |
| 11 096 (typical 2 MiB document) | worst case about 1 550 | not read to the end | not applicable | `unreadable`, reason `budget`, after exactly 800 queries |

The worst case per read is one live and one reconstruction query per 50 codes, one withdrawal query per 50 live rows and two queries (redirect, movie) per 50 distinct Film ids.

## What exhaustion means

A budget-exhausted read is one `unreadable` read with reason `budget`, the queries spent and the budget. There is no partial coverage inside one read, and a retry repeats the same reads, so an archive whose verified codes need more than the budget stays degraded on every request. Each verified row then keeps its admission-only verdict (the stored admission, or `evidence_unreadable` without one) and carries `coverage.readReason: budget`, never a negative. `evidenceBeforeFilter` returns `evidence: {verified, unreadable, byReason}` for the whole document so the eventual route can expose the degraded coverage; today it is not wired. A continuation (reading the evidence of a code group per request, or only for the served page) is an activation design question that is not decided here and would not introduce a permanent ceiling.

Byte accounting uses the UTF-8 size of each bound list. A budget that is not a positive integer is refused as `budget_invalid`.
