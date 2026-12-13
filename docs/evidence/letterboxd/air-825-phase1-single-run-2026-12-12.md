# AIR-825: single Phase 1 reverse verification run (2026-12-12)

Status: one operator submission, read/classify only. No import, no Phase 2, no recognizer, no flag, Task, Access or schema change. Values below are sanitized; no token, header or credential is recorded.

## Authorization and delivery

- Owner GO 2026-12-12 19:25 Madrid (18:25 UTC) for the exact envelope `{phase: 'phase1', ids: ['27205', '603', '128876'], pinDigest: 'P0.515d4c82e7d6d35e9f95961b56b5647b', expiresAt: '2026-12-12T21:00:00.000Z'}`.
- Delivered by PR #1473 (main `778d9b9`), exact-head CI and `Deploy to Cloudflare` succeeded (run 49013867739); serving version confirmed by the Controller.
- Fresh exact preview immediately before the send: `executable=true`, `refusal=null`, `committed=false`, pinDigest unchanged.

## The run (19:20:56 to 19:21:03 UTC, one submission, no retry)

| TMDB id | Outcome | Detail |
|---|---|---|
| 27205 | `classified`, state `unresolved`, reason `not_a_landing`, stop | Exact search page: HTTP 200, body length 87,609 (UTF-16 code units, not measured bytes), complete markup, `candidateCount` 0, no next page, capture `complete`. Requests: 1 preflight (TMDB movie-detail check), 1 search, 0 shortlink, 0 film, 0 TMDB import. |
| 603 | `not_attempted` (`after_stop`) | 0 requests. |
| 128876 | `not_attempted` (`after_stop`) | 0 requests. Zero-result control `unavailable` (`control_not_attempted`). |

Totals: 1 Letterboxd request (search), 1 TMDB request (the movie-detail check of the preflight, counted as `preflight.total` 1), 0 imports. Both are inside the approved ceiling (at most 12 Letterboxd and 2 TMDB requests).

## Readback (19:21:14 UTC, preview, no write)

All pins equal the approved set: schema 73, upstream `enforce`, `cooldownUntil` null (no cooldown write, as no transport-failure signal was sent), `watchlistDue` false, no live Sync slot, Sync `cloudflare`/epoch 1/no quarantine, Watchlist `d1` generation 3 open, Ratings `idle`, admission `d1` generation 2.

## Interpretation and limits

The first id stopped the composition under the STOP rule (the answer was not a landing page). This is a classification of one search response, not proof of absence of the film and not evidence for the other two ids. The zero-result control was not reached, so no conclusion about the control can be drawn. The grant is returned to `null` by the cleanup delivery regardless of this outcome; further verification needs a new reviewed envelope and GO.

## Offline RCA: why the search page produced zero candidates (no new upstream request)

Scope: analysis of the code and the already retained facts only. No upstream call, grant, import, Task, flag or Access change.

### What is established

- The request was the exact search URL `https://letterboxd.com/search/tmdb%3A27205/` (`createReverseTransport`, `isExactSearchUrl`). The final URL class was `exact_search`: no redirect to a film landing.
- The answer was HTTP 200, body length 87,609 (UTF-16 code units, not measured bytes), complete markup (the body ends with `</html>`), not a challenge page (the challenge check runs first and would have stopped as a typed signal), no next-page link, and `searchFilmPaths` found zero film paths.
- `searchFilmPaths` accepts only `<div ... data-component-class="LazyPoster" ... data-item-link="/film/<slug>/">`. Zero such tags with a valid link yields `candidateCount` 0.
- With zero candidates and no composition-supplied zero-result recognizer, the transport returns the search response unchanged (the import branch is unreachable by design in Phase 1), so the classifier reports `unresolved` / `not_a_landing`. This is the specified STOP, not a defect in the stop logic.

### What cannot be told from the retained data

The two explanations are indistinguishable from what was kept:

1. the page genuinely has no result for `tmdb:27205`, or
2. the page has results in a markup shape the `LazyPoster` grammar does not read (for example a different attribute such as a target or film link, or a result list that is not rendered into the server HTML).

TMDB 27205 is a widely known film, so a genuine zero-result is implausible, but that is a prior, not evidence. The observation records only counts (`candidateCount`, `bodyBytes`, `completeMarkup`, `nextPage`); the page body, its tag counts and any "no results" marker were not retained. The existing fixtures do not close the gap: `searchHtml` in `tests/letterboxd-reverse-transport.mjs` is synthetic, and the `LazyPoster` grammar is proven only on Watchlist pages (`src/sources.js`), not on search pages. The [transport research](air-825-s4b-transport-research-2026-12-08.md) already listed "the live search page shape" as the unknown the canary had to settle.

### Exact missing fact

For the page whose decoded text was 87,609 UTF-16 code units long (not a measured byte count): how many `data-component-class="LazyPoster"` tags it holds, whether any `/film/<slug>/` link appears and under which attribute, whether a result container is present, and whether an explicit no-results marker is present.

### Proposal (not implemented; needs a decision, no code in this change)

1. Offline, testable: extend the Phase 1 `observation` with bounded structural counters that carry no page text (`lazyPosterTags`, `filmHrefCount`, `dataItemLinkCount`, `resultItemCount`, `noResultsMarker` boolean), so any future search answer discloses which explanation holds without retaining the body. This closes the observability gap and changes no request.
The counters are diagnostics, not a recognizer: an unknown markup shape or a client-rendered response may remain unknown, and the absence of a detected challenge or of a recognized result is not proof of what the page means. Delivered inert by the [search diagnostic](../../runbooks/letterboxd-reverse-resolve.md#phase-1-search-diagnostic-inert-separate-grant-delivered-offline-never-executed-by-delivery) (grant `null`).
2. Then, only with a separate exact envelope and owner GO: one read-only GET of the same search URL for TMDB 27205 (1 Letterboxd request, no import, shared cooldown), to read those counters. Until then no new upstream request is made.


## Correction (same day)

The first version of this note, the runbook status paragraph and the AIR-825 handoff comment said "0 TMDB requests". That was wrong: the run reported `preflight.total` 1, and the preflight is the TMDB movie-detail check, so exactly one TMDB request was made (within the approved ceiling of two). The observed counts are otherwise unchanged. The `bodyBytes` value is the JavaScript string length (UTF-16 code units) of the decoded page, not a measured UTF-8 byte count.
