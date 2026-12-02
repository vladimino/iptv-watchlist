# AIR-623: archive evidence readiness (live gate, sizes and request budget)

**Date:** 2026-12-01 to 2026-12-02 (UTC); the continuation, the route measurement and the activation plan below are 2026-12-02. **Source:** read-only D1 `SELECT`s on database `iptv` through the Cloudflare D1 connector (`rows_written` 0, `changed_db` false on every call) and `node tests/identity-work-archive-evidence.mjs` on the sqlite D1 stand-in. No writer, flag, Task, Access, import or migration was touched. This report claims readiness of the inert read only; it does not claim readiness to activate.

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

**Route reserve (200): the candidate lane is measured, the Limbo lanes are not.** `tests/identity-work-route-budget.mjs` runs the real functions of `src/admin/identity-work.js` at marker `d1` against the real Ratings store, the real admission authority and the sqlite D1 stand-in, with an R2 bucket that fails on any call. The candidate lane makes **23 D1 queries**: registry 2, archive list 10, candidate document 10, admissions 1. A request that also reads the Limbo lanes adds the Limbo reads, which are bounded by their own contract (the observation index is documented at about 40 statements) and are **not measured here**. So 200 is a margin over about 23 measured plus about 40 documented queries (about 65), not a proven figure for an all-lane request. The activation change has to measure the full route end to end and may change the reserve.

Fixture (offline, `maxBinds` 100): every code has its own surviving Film with its own trusted movie, half of the admissions name a Film that does not exist, every third code has a second live row naming another Film, every fourth code reaches its Film through a redirect. Writes are 0 in every case.

| Codes | D1 queries | Rows returned | Bound lists, bytes (largest list) | Result |
| --- | --- | --- | --- | --- |
| 703 (largest admission archive) | 89 | 3 047 | 113 624 (3 351) | read |
| 5 000 (admission cap) | 609 | 21 667 | 820 695 (3 351) | read |
| 11 096 (typical 2 MiB document) | worst case about 1 550 | not read to the end | not applicable | `unreadable`, reason `budget`, after exactly 800 queries |

The worst case per read is one live and one reconstruction query per 50 codes, one withdrawal query per 50 live rows and two queries (redirect, movie) per 50 distinct Film ids.

## Bounded continuation (inert, not wired)

`evidenceCandidatePage` walks the candidate rows in short-code order after the cursor and reads the evidence of the verified ones in groups of 50 codes only as far as the page needs it. A full page stops reading. A page that has spent the request budget stops **before** the group it could not read and returns the last short code it examined, so the next request continues there. The first group of a request is always decided: if it cannot be read, its rows keep the admission-only verdict and the result says why, so every request makes progress. The filter is applied per row after the verdict, so a regression hidden by the admission-only filter reaches the page, and the cursor never goes backwards. A short or empty page with `exhausted: false` is expected and the caller continues. No archive is unreadable because of its size and there is no permanent ceiling.

| Case | Result |
| --- | --- |
| 703 codes, four filters (all, unresolved, one disposition, `q`) | the paged rows equal the whole-archive decision row for row, disposition, reason and Film proof; 0 unreadable |
| First page of 25 rows | one group, far below the budget |
| 11 096 verified codes (a 2 MiB document) with the only conflicts at the end of the order, default filter | 3 requests, queries 800 + 535 + 5, each within the budget, 0 unreadable, all 30 conflicts delivered in order, 0 rows written |
| Budget of 1 query | the first group is served admission-only with `byReason.budget`, `exhausted: false`, the cursor moves |
| Caller asks for more than the allowance | clamped to the budget (800) |
| List element longer than 256 bytes, or a budget that is not a positive integer | the code is `invalid_value` and not sent, an invalid Film id is dropped, `budget_invalid` is refused; 50 elements of at most 256 bytes always stay under the 32 KiB cap |

What it still costs: a request that has to scan most of a very large archive to fill a filtered page (for example the unresolved list of an archive whose verified rows are almost all resolved) spends its whole budget and returns a short page, and the walk takes several requests. That is the price of not hiding a regression, and the owner page already continues until `nextCursor` is `null`.

## What a failed read means

One read that cannot finish is `unreadable` with its reason, the queries spent and the budget; inside the continuation only the group it belongs to is affected. Each verified row of that group keeps its admission-only verdict (the stored admission, or `evidence_unreadable` without one) and carries `coverage.readReason`, never a negative. The page returns `evidence: {verified, unreadable, byReason, stoppedBy}` so the route can expose degraded coverage.

## Activation plan (not delivered, needs a separate owner activation GO)

Gate: at least one qualifying live row exists (today 0), marker `d1` open, a verified candidate whose short code carries it.

Minimal diff, `src/admin/identity-work.js`, candidate branch after `candidateRows`:

```text
- const served=pageCandidateRows(filterRows(all,query),place.after,limit-rows.length);
+ const served=await evidenceCandidatePage(env,sha,{rows:all,admissions,query,after:place.after,room:limit-rows.length});
+ page.evidence=served.evidence;
  rows.push(...served.rows);
  if(!served.exhausted){next={lane,sha,after:served.last,etag:read.etag};break;}
```

Also in the activation PR: bundle the module like the other scoped sources, expose `page.evidence` under `coverage.letterboxd_rated_candidate.page`, add the new `film_identity_evidence`, `film_redirect` and `film_external_id` `SELECT`s to the GET side-effect baseline and audit, update the route tests, and measure the queries of the whole route. The cursor now names the last short code examined, not only the last served; the document-etag check is unchanged.

Rollback: restore the one replaced line (the admission-only `pageCandidateRows(filterRows(...))`); no ledger, flag, Task or data change is involved.

Natural readback after the GO and one real qualifying live row: `GET /api/admin/identity-work?type=letterboxd_rated_candidate&archive=<sha>&include=resolved&limit=25`, read only, 0 rows written. Expected: that candidate shows `film.proof` `identity_evidence` or `film_rated_admission` with the same current survivor and movie as the evidence row, `coverage.letterboxd_rated_candidate.page.evidence.unreadable` 0 for the page, and the next pages reach the end of the archive through `nextCursor`.

Byte accounting uses the UTF-8 size of each element and list.
