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

**Route reserve (200): the whole route is measured on the real bundle.** `tests/identity-work-route-queries.mjs` runs the production bundle with the harness of the GET side-effect audit at admission marker `d1` against a D1 stand-in with the Ratings domain installed, a page archive of 703 verified candidates and the audit's Limbo world. The route is read only: no D1 or R2 write and no R2 read were seen.

| Request | D1 queries |
| --- | --- |
| `type=letterboxd_rated_candidate&archive=<sha>&limit=25` (candidate lane: registry 2, archive list 14, document 14, admissions 1) | 31 |
| `type=film&limit=25` (Film lane alone) | 2 |
| `limit=25` (all lanes, the biggest request of the route in this world) | 47 |
| all lanes with a full Discovery observation index (47 + `ceil(3000 / 80)` = 47 + 38, the 38 an extrapolation from `OBSERVATION_INDEX_MAX_ITEMS` and `SHOW_READ_CHUNK` read from the code, not measured) | 85 (estimate) |

So the estimate for this fixture plus the observation-index extrapolation is 85 queries (47 measured + 38 derived from code constants) against the reserve of 200, and with an evidence read of up to 800 the invocation stays under 1 000 (85 + 800 = 885). The all-lanes request covers all five lanes (Film, EPG observation, Watchlist admission, diary, candidate) and reaches a `read_whole` candidate page. The figures are measured on the bundle as of the merge of main into this branch (2026-12-21); `tests/identity-work-route-queries.mjs` pins 31, 2, 47 and the 38 extrapolation, so a later change fails the test and forces this table to be updated. It is a measured scenario, not a universal bound: the audit world holds no Discovery observations (the last row is extrapolated) and the other variable reads of the route (the Limbo issue reads, the Watchlist admission page, the diary document) are not shown bounded by it. 200 remains a margin, not a product limit, and the activation change must repeat the measurement on the wired route. `tests/identity-work-route-budget.mjs` measures the candidate-lane functions alone and reports its own figure (candidate lane: registry 2, archive list 14, document 14, admissions 1, total 31).

**Superseded on 2026-12-23 ([AIR-1030](../architecture/air-1030-admin-live-limbo-2026-12-23.md)):** the shows of a full observation index are now one statement, not 38; the test pins the estimate as 48. The figures above are those of 2026-12-21.

Fixture (offline, `maxBinds` 100): every code has its own surviving Film with its own trusted movie, half of the admissions name a Film that does not exist, every third code has a second live row naming another Film, every fourth code reaches its Film through a redirect. Writes are 0 in every case.

| Codes | D1 queries | Rows returned | Bound lists, bytes (largest list) | Result |
| --- | --- | --- | --- | --- |
| 703 (largest admission archive) | 89 | 3 047 | 113 624 (3 351) | read |
| 5 000 (admission cap) | 609 | 21 667 | 820 695 (3 351) | read |
| 11 096 (typical 2 MiB document) | worst case about 1 550 | not read to the end | not applicable | `unreadable`, reason `budget`, after exactly 800 queries |

The worst case per read is one live and one reconstruction query per 50 codes, one withdrawal query per 50 live rows and two queries (redirect, movie) per 50 distinct Film ids.

## Bounded continuation (inert, not wired)

`evidenceCandidatePage` walks the candidate rows in short-code order after the cursor and reads the evidence of the verified ones in groups sized to the budget that is left, only as far as the page needs it. A full page stops reading. A group denser than its estimate is halved and read again, so it is reduced and never skipped; a speculative attempt spends at most 4 times its estimate, so probing is cheap and the rest of the request is left for a single code. A spent budget stops the page before the group it could not read, and the cursor is the last code **decided**, so the next request continues there. A group that was never read is never passed: when nothing can be decided at all the result is `incomplete`, names the blocked code, keeps the cursor and is not an exhausted scan. `retry_alone` (part of the allowance went to probing, so nothing is proven) is retried at the same cursor with `groupSize: 1`; only `code_over_budget` / `budget_too_small` (failed alone with the whole allowance) is final. The filter is applied per decided row, so a regression hidden by the admission-only filter reaches the page. No archive is unreadable because of its size and there is no permanent ceiling.

| Case | Result |
| --- | --- |
| 703 codes, four filters (all, unresolved, one disposition, `q`) | the paged rows equal the whole-archive decision row for row, disposition, reason and Film proof; 0 unreadable |
| First page of 25 rows | one group, far below the budget |
| 11 096 verified codes (a 2 MiB document) with the only conflicts at the end of the order, default filter | 3 requests, queries 798 + 535 + 5, each within the budget, 0 unreadable, all 30 conflicts delivered in order, 0 rows written |
| 50 verified codes, five conflicts at positions 45 to 49, unresolved filter, budget 6 (a 50-code group needs 7 by estimate) | the group is reduced to 25, the first request stops with the cursor on the 25th code, the next one reads the rest; all five conflicts are delivered, 0 unreadable |
| Same archive with 3 000 live rows on the 4th code, caller budget 60 | the page says `retry_alone`, the retry alone also fails, so `incomplete` / `budget_too_small`; `blocked` is exactly that code, the cursor stays on the code before it, nothing after it is served |
| Same dense code, budget just above its isolated cost | the first page spends part of it probing and says `retry_alone`; the same cursor retried with `groupSize: 1` decides it, all late conflicts arrive, nothing is final-incomplete |
| First code whose isolated read costs 446 queries (15 001 live rows, its decisive conflicting row last in key order), default allowance | a fresh page decides it after 5 splits; it is delivered as `evidence_conflict` under the unresolved filter, followed by the late conflicts |
| Same dense archive with the whole allowance | decided completely, the late conflicts arrive |
| Budget of 1 query | `incomplete` / `budget_too_small`, cursor unchanged, no rows, `complete: false` |
| Storage error | each group keeps its admission-only verdict, `evidence.unreadable` equals `evidence.verified`, `byReason.evidence_read`, `complete: false` |
| Caller asks for more than the allowance, or a budget that is not a positive integer | clamped to 800, or `budget_invalid` |
| 40 valid codes of 290 four-byte characters (46 KB of list) | split into more lists by serialized size, none rejected, largest list under 32 KiB |
| A Film id of 17 000 quotes (17 KB raw, 34 KB serialized), and one of 16 000 quotes | the first cannot fit one list: explicit `unreadable`, counted in `stats.rejected`, a stored admission is kept; the second is sent as a singleton list under 32 KiB |
| A code of 301 characters, a Film id without the `film:` prefix | refused and counted in `stats.rejected` (`invalid_value` for the code); a valid 405-character Film id is kept |

Validation follows the schema and not an arbitrary cap: a stored short code is 1 to 300 characters (migration 0041), a Film id is `film:` plus a suffix (`film.id CHECK LIKE 'film:%'`, evidence `film_id` 6 to 300 characters), an evidence key is exactly 64 hex characters.

What it still costs: a request that has to scan most of a very large archive to fill a filtered page (for example the unresolved list of an archive whose verified rows are almost all resolved) spends its whole budget and returns a short page, and the walk takes several requests. That is the price of not hiding a regression. Before activation the route has to treat the `incomplete` page explicitly (see the reference): the owner page already handles an empty page with a `nextCursor`.

## What a failed read means

One read that cannot finish is `unreadable` with its reason, the queries spent and the budget; inside the continuation only the group it belongs to is affected. Each verified row of that group keeps its admission-only verdict (the stored admission, or `evidence_unreadable` without one) and carries `coverage.readReason`, never a negative, and the page is `complete: false`. The page returns `evidence: {verified, unreadable, byReason, stoppedBy, blocked}` so the route can expose degraded coverage.

## Activation plan (not delivered, needs a separate owner activation GO)

Gate: at least one qualifying live row exists (today 0), marker `d1` open, a verified candidate whose short code carries it.

In place and inert (this change and the two before it): the pure decision, the reader and `evidenceCandidatePage` with bounded continuation, probing and the `retry_alone` contract; the cursor decoder that accepts the optional `groupSize` (absent or exactly 1); the owner page rendering of `coverage.letterboxd_rated_candidate.page.evidence` (incomplete with the blocked code and the retry or final reason, degraded with the unreadable count by reason, stopped by budget), which never reads such a page as an empty queue, and keeps what an earlier page of the same query left undecided on screen across appended pages (client-level multi-page tests: a degraded empty page followed by a clean terminal page, `retry_alone` followed by success, a final incomplete after a degraded page, counts summed across archives, a new query and a reload starting clean); the whole-route measurement; the read-only SQL audit of the reader (every statement is a read by the audit's own classifier and touches only `film_identity_evidence`, `film_redirect`, `film` and `film_external_id`).

Minimal diff, `src/admin/identity-work.js`, candidate branch after `candidateRows`:

```text
- const served=pageCandidateRows(filterRows(all,query),place.after,limit-rows.length);
+ const served=await evidenceCandidatePage(env,sha,{rows:all,admissions,query,after:place.after,room:limit-rows.length,groupSize:place.groupSize});
+ page.evidence={...served.evidence,status:served.status,reason:served.reason||null,complete:served.complete};
  rows.push(...served.rows);
+ if(served.status==='incomplete'){if(served.retry)next={lane,sha,after:place.after,etag:read.etag,groupSize:1};break;}   // reported; a retry runs in the NEXT request with the code alone, a final incomplete has no cursor
  if(!served.exhausted){next={lane,sha,after:served.last,etag:read.etag};break;}
```

Still to do in the activation change: bundle the reader like the other scoped sources, pass `place.groupSize` from the decoded cursor, add the three new tables' `SELECT`s to the GET side-effect baseline and audit, extend the route tests, and repeat the whole-route measurement on the wired route. The cursor now names the last short code decided, not only the last served; the document-etag check is unchanged.

Rollback: restore the one replaced line (the admission-only `pageCandidateRows(filterRows(...))`); no ledger, flag, Task or data change is involved. The cursor `groupSize` and the page rendering stay inert without the route change.

Natural readback after the GO and one real qualifying live row: `GET /api/admin/identity-work?type=letterboxd_rated_candidate&archive=<sha>&include=resolved&limit=25`, read only, 0 rows written. Expected: that candidate shows `film.proof` `identity_evidence` or `film_rated_admission` with the same current survivor and movie as the evidence row, `coverage.letterboxd_rated_candidate.page.evidence.unreadable` 0 for the page, and the next pages reach the end of the archive through `nextCursor`.

Size accounting uses the exact serialized JSON of each list.
