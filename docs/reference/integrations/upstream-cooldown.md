# Shared upstream cooldown (AIR-604, UC1)

Contract of the shared, durable cooldown per upstream scope ([ADR 0211](../../adr/0211-catalog-enrichment-producer.md) decision 5, Accepted; card UC1 of [ADR 0207](../../adr/0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 7). It is **delivered dormant**: the mode row is absent or `off`. The schema ([migration 0045](../../../migrations/0045_upstream_cooldown.sql)) was applied to production on 28 Nov 2026 in the AIR-603 window ([evidence](../../evidence/d1-migration/air-603-window-apply-2026-11-28.md)) with both tables empty; a deploy never applies a migration, and every mode change is a separate owner production operation. This document describes the delivered code and the contract, not the present production state (read that live).

## What it is, and is not

- One row per **scope** in `upstream_cooldown`: `tmdb` (the one bearer), `letterboxd` (Worker egress to `letterboxd.com` and `boxd.it`), `wikidata` (`query.wikidata.org`). A scope is a rate-limit or credential domain, never a producer. A cooldown of one scope never blocks another scope.
- It is **not a request-rate limiter**: no token bucket, no shared spacing. Each caller keeps its own spacing and its own retry policy. A skipped request costs the caller **no attempt, no failure and no quarantine budget**: the caller maps it to its existing not-now path.
- The EPG XMLTV source, the Monitor's Telegram and webhook calls and the Cloudflare Access certificate fetch are out of scope (single caller with their own pause, or infrastructure).

## Signals

| Response | Cooldown |
| --- | --- |
| 429 | `rate_limited`; `Retry-After` (seconds or an HTTP date) clamped to 30-3,600 s, otherwise 300 s |
| Cloudflare challenge (`cf-mitigated: challenge`, or a challenge page) | `challenge`; the same clamp, otherwise 900 s |
| 403 | `forbidden`; the same clamp, otherwise 900 s |
| 404, 5xx, timeout, network error, success | none: one entity or a transient fault stays the caller's local retry |

The write is `INSERT … ON CONFLICT(scope) DO UPDATE` with `until_at = MAX(until_at, excluded.until_at)`; the reason and `Retry-After` follow the latest `until_at` only. It is commutative, so concurrent writers never shorten a cooldown, and triggers refuse a direct shortening and any delete. An expired row is inert and is overwritten, never deleted.

## Modes (`upstream_coordination`, singleton row `id = 1`)

| Mode | Behaviour |
| --- | --- |
| `off` (default; an absent row, an absent table or an unreadable row) | today's behaviour; the only D1 read is the mode row; no cooldown is read or written |
| `observe` | writers write cooldowns and count each "would have skipped" decision (`stats.wouldSkip`); nothing is skipped |
| `enforce` | callers skip a scope while its cooldown is active |

**Fail-safe:** an absent or unreadable table or mode row means `off` for that call; a failed cooldown write is swallowed and the caller's local backoff still applies. Coordination never blocks production work and never makes a caller more aggressive. The mode is read once per caller run; the cooldown row is read before each request. Rollback is `off`, which needs no code revert.

## Callers

Code: `src/upstream-cooldown.js` (scoped as `UpstreamCooldown` in the Worker bundle, `build.mjs`). A caller gets a coordinator through `upstreamCoordinator(env, caller)` (`src/sources.js`), which is `null` where the module is not in scope; `null` is today's behaviour.

| Scope | Caller (writer path) | A skip becomes |
| --- | --- | --- |
| tmdb | Discovery chunks, the owner poster route and the poster weekly cron, `movieDetail` of the Diary check, the Watchlist admission and the archive step (`tmdbRequest`, `movieDetail`) | Discovery: `error.retryAt = until` (the existing 429 not-now path, no attempt charged); poster cron and route: the same `retryAt` outcome (`rate_limited`, no `retryAttempts` increment); identity checks: transport stop `upstream_cooldown`, no attempt |
| tmdb | `GET /api/integrations/tmdb/status` (**read-only**: `peek`, never writes) | answers `503 {connected:false, stage:'upstream_cooldown'}` without a request; on a 429 of a sent request it reports the status as before and writes nothing |
| letterboxd | Sync Watchlist scan (`getHTML`), legacy Watchlist sync, metadata-sync film pages | scan: the existing non-charging `rate_limited` outcome, reason `upstream_cooldown`; metadata sync: the film is skipped without a failure and `run.upstreamCooldown` counts it |
| letterboxd | Diary page (`syncHistory`) | the existing `rate_limited` Diary outcome, stop reason `upstream_cooldown_page_N`; no ratings attempt. The slot phase reports that as Ratings `rate_limited` with reason `upstream_cooldown`, distinct from an HTTP 429 (`http_429`) |
| letterboxd | identity checks of the Diary and the Watchlist admission and the archive step (`follow`, film-page fetch) | transport stop `upstream_cooldown` with the cooldown end (`until`): no attempt, queue place kept, and the next attempt is the **later** of the local transport backoff (15 min x 2^streak) and the shared cooldown end |
| letterboxd | removal-phase rating refresh (callers `removal-rating` at the queue's pre-claim check and `removal-rating-request` at the request) | checked **before** the claim and **again at the real request** (`refreshPersonalRating`, because a cooldown can appear during the awaited plan and claim): `pausedUntil = max(pausedUntil, until)`, `pausedBy = upstream_cooldown`, `lookup.stoppedBy = upstream_cooldown`; a skip after the claim **releases the claim**, restoring the exact pre-claim attempt, time and result, so no attempt is consumed; the run outcome comes from the Diary part, so it is not a failure; a 403, 429 or challenge of a sent lookup writes the cooldown |
| wikidata | metadata sync, EPG localization, the archive enrich step (`localizeFilmTitles`, `localizePeople`, `localizeByLetterboxd`) | the step stops asking Wikidata and counts no localization error, and **the localization is incomplete, never completed**: metadata sync does not set `peopleNamesVersion` 2 / `peopleLocalizedAt` (the film stays pending for the next step; titles and people not found stay uncached for the next EPG step), and the archive enrich step stores no localization, does not mark the enrichment `done` and parks with the non-charging stop `upstream_cooldown` (an explicit resume after the cooldown completes it). The skip is counted in `run.upstreamCooldown` and logged |
| tmdb, letterboxd, wikidata | Catalog Enrichment producer (`src/catalog-enrichment-sources.js`, one coordinator per Workflow run) | an active cooldown is a transport outcome `upstream_cooldown`: no request is sent, no failure is charged and no attempt is consumed. In the tick's `bySource` entry, `requests` counts fetches that were sent, `cooldownSkips` counts cooldown skips, and `transport` counts every transport outcome, including a cooldown skip, a 403, a 429, a 5xx, a timeout and a network error. `transport` is therefore not a request count and is not equal to `cooldownSkips`. A 404 does not set a cooldown. Offline coverage of the no-request and cross-scope cases is `tests/catalog-enrichment-sources.mjs` |

**Not a Worker caller:** `src/letterboxd-tmdb-search.js` is a script-side offline tool.

## How a response is classified (challenge included)

A known signal never depends on the body. Every writer path records the **status and the headers first and on their own**; only then does a body matter, and a body is read once and never buffered without a bound. A recorded response is recorded once (a second call for the same response never writes or counts twice).

- **Known status or header signal** (429, 403, `cf-mitigated: challenge`): recorded before any body access. For an HTML reader the answer is **blocked**: no body is read for it, a failed or oversized body cannot hide it, and the entity never gets a verdict. `getHTML` and `refreshPersonalRating` raise their existing HTTP 403 error (`refreshPersonalRating` before its 404 branch, so a 404 with a challenge header is not `not_found`); the Diary page reports its `blocked` outcome and counts no page; the bounded identity fetches return the existing **transport stop** (`rate_limited`, `forbidden` or `challenge`, from the identity classifier) even when the body is oversized or unreadable, so the Diary and Watchlist attempt is never charged and the item never walks to the six-attempt review cap. Without coordination (`off`, no coordinator) an oversized body is classified exactly as before.
- **A challenge page behind a 200 with no header** is found by the shared classifier in the caller's **one** body read: HTML readers read the page once and hand it over (`getHTML`, the Diary page, `refreshPersonalRating`, the bounded identity fetches); JSON callers read the text once (`coordinatedJson`: Discovery's TMDB request and the Wikidata localization) and parse it only if no signal was found, so a challenge page is a recorded block and an error, never data.
- **A non-ok answer of a JSON API or a `fetch`-style caller** is read as a bounded prefix (32 KiB) of the **original** response, only while coordination is on and never for a 404; the callers do not use a non-ok body. There is no `clone()` and the cancellation of the remainder is disposed of, never awaited: a tee's cancellation can wait for the other, unread branch and must not hold a caller (the reviewed reproduction is a 65,536-byte 403 through Discovery and Wikidata, which now completes).
- With `off` nothing above is read or changed: a `200` challenge page is returned as today.

## Evidence for the rollout (observe, UC2)

Each coordinator counts its decisions (`skipped`, `would_skip`, `written`, `write_failed`) and writes one JSON line to the Worker log, `{"event":"upstream_cooldown","decision":...,"caller":...,"scope":...,"count":n,...}`, at the 1st, 2nd, 4th, 8th ... occurrence (logarithmic volume; cardinality is bounded by the caller list and the three scopes). The metadata sync and EPG localization runs also keep the four counters in `run.upstreamCooldown`. Nothing is written to storage for evidence and no GET or MCP read is involved. In `observe` the callers send their requests, write cooldowns on signals and count would-skip decisions, so the log shows the decisions `enforce` would have taken at each guard (not the number of requests it would have prevented, see the operator paragraph below); `off` and an absent state produce no evidence. A failed cooldown write is logged as `write_failed` and never fails the caller.

**Operator and aggregation (AIR-609 and AIR-610, dormant until a separate GO).** The mode is moved only by `scripts/upstream-cooldown-mode-production.mjs`, which performs four transitions: `off -> observe`, `observe -> enforce`, `observe -> off` and `enforce -> off` (one guarded statement, exact predecessor mode and revision, strict reads, operator digest and Time Travel bookmarks). `off -> enforce` and `enforce -> observe` are refused. Its outcome is judged from the control row alone; cooldown rows that natural callers write meanwhile are reported separately and never make a committed mode write uncertain. The log lines are summarized offline by `scripts/upstream-cooldown-evidence-report.mjs`. That aggregator was built for UC2 (`observe`): it turns the logarithmic sample into an exact, **conditional** range of decisions per coordinator stream, scope, caller and decision, and it flags `actual_skips` whenever a `skipped` decision appears. It does not record which mode the coordinator had cached, so a `skipped` line is not by itself an enforce defect or an observe defect, and the flag must not be read as a UC3 verdict. UC3 evidence is the control-row readback plus the callers' own outcomes (`bySource.requests`, `bySource.cooldownSkips`, `bySource.transport`, run records, expiry). The tool still flags a failed write, a duplicate, an overlapping, truncated or empty export, and it never proves completeness. **A decision is not a request:** a guard counts a decision where it looks at the scope, the removal path looks twice for one lookup (callers `removal-rating` before the claim and `removal-rating-request` at the request), and `would_skip` is not the number of requests `enforce` would have prevented. Procedure, rollback and the report template: [observe runbook](../../runbooks/upstream-cooldown-observe.md) and [enforce runbook](../../runbooks/upstream-cooldown-enforce.md).

## Read side effects

No GET, HEAD or MCP read writes the cooldown. The TMDB status probe stays the one registered outbound read of the baseline (`tmdb-status-probe`, ADR 0107); it reads the mode and the cooldown and writes nothing. `tests/get-write-audit.mjs` is unchanged.

## Tests

`tests/upstream-cooldown.mjs` (migration, policy, monotonic write, modes, fail-safe), `tests/upstream-cooldown-callers.mjs` (Discovery, the status probe, the page reader, Wikidata, identity fetches), `tests/removal-ratings-cooldown.mjs` (removal phase through the real pipeline, including a cooldown that appears during the claim), `tests/upstream-cooldown-metadata.mjs` (the real metadata sync step: no completed marker on a skip, retry after expiry), `tests/upstream-cooldown-mode-production.mjs` (the mode operator and the evidence aggregator, the latter checked against the real coordinator), the archive enrich, Diary page, identity retry-time and weekly poster cron cases of `tests/letterboxd-rated-candidates.mjs`, `tests/letterboxd-diary.mjs`, `tests/letterboxd-diary-identity.mjs` and `tests/catalog-poster-weekly.mjs`.
