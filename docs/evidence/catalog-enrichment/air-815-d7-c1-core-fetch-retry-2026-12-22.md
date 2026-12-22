# AIR-815 D7: Watchlist first-core next-tick retry (04:30 Madrid 22 Dec 2026)

22 Dec 2026. Read-only production diagnosis of the 04:30 Madrid Letterboxd Sync after #1858, then an offline drain-order fix. No production write, flag, Scheduled Task, Access change, forced Sync, or Catalog Enrichment kick. Cards: [AIR-815](https://trello.com/c/tUbTyFQe), [AIR-697](https://trello.com/c/hgcBWBXg). Clock: [ADR 0232](../../adr/0232-watchlist-discovery-handoff-and-acknowledgement.md) from `letterboxd_slot.closed_at`. Prior slices: [C1 Person-inbox drain order](air-815-d7-c1-drain-2026-12-21.md), [C1 Person skip after backoff](air-815-d7-c1-backoff-2026-12-21.md). Live observation notes: Project store `internal/air-815-d7-natural-sync-0430-22dec.md`.

**Verdict: #1858 held Person (`personSignals=0`) while Watchlist first-core was outstanding. Identity and discovery handoff of version 36 passed inside ten minutes. Usable core did not.** Slot `2026-12-22T0430` `closed_at` 04:32:01 Madrid. Core fetch threw, `deferFilm` applied the 1/5/15 ladder, and `retry_at` landed after the 04:42:01 ceiling.

This page does not close AIR-815 or AIR-697. Natural three-case acceptance still waits on a later ordinary Sync after this change is deployed. No forced Sync.

## Pins (diagnosis)

| Item | Observed |
| --- | --- |
| Slot | `2026-12-22T0430`, `closed_at` 2026-12-22T03:32:01.184Z (04:32:01 Madrid) |
| D7 ceiling | 04:42:01 Madrid |
| Add | LID `MQnm` Evil Dead Wrath (2028) → `film:tmdb:1280608` (new) |
| Identity | 04:31 Madrid, before close. Trusted LID `MQnm`, TMDB `1280608` |
| Handoff | `discovery_handoff` version 36 `done` 04:33:29 Madrid |
| Serving Worker | `bf8b955c` 100%, after #1858 merge `371bfc54` |
| At ceiling 04:42:38 Madrid | no `film_metadata`; core letterboxd+tmdb `due` since 04:31:56, `updated_at` 04:41:22; `transport_streak=3`, `failures=0`, `failure_class` null, `pending_since` null, `retry_at` 04:56:22 Madrid |
| Diary cooldown | `letterboxd:diary` until ~04:46 Madrid (covers the whole 10-minute window). Catalog `boxd.it` is the `general` class, skipped while that cooldown is live |

## Ticks

| Tick | Window (Madrid) | Stop | personSignals | addressed | errors / deferred | notes |
| --- | --- | --- | --- | --- | --- | --- |
| `g1545` | 04:31:42–04:33:54 | (replan then partial) | 0 | 2 | 1 / 1 | first core request, then uncaught `processFilm` throw; `deferFilm` +1 min |
| `g1546` | 04:33:57–04:34:32 | `error_backoff` | 0 | 1 | 3 / 3 | second throw; `deferFilm` +5 min |
| `g1547` | 04:35:36–04:37:39 | | 0 | 0 | 1 | background; retry not due |
| `g1548` | 04:37:45–04:38:05 | `error_backoff` | 0 | 0 | 3 / 3 | |
| `g1549` | 04:39:09–04:41:12 | | 0 | 0 | | ~23 s before `retry_at` |
| `g1550` | 04:41:15–04:41:47 | `error_backoff` | 0 | 1 | 3 / 3 | third throw; `deferFilm` +15 min → 04:56:22, past the ceiling |

`lastError=error`, `failedStatements=0`, `requests=1` on the throws. Not a D1 statement failure and not `afterOutcome` transport (`failure_class` would be `transport` and `pending_since` would be set). `send()` already maps a `fetchImpl` throw to `network_error`; the live throw escaped `processFilm` after that request (a non-Response or a later step), so `deferFilm` ran.

## Mechanism

1. **First core fetch failed.** One TMDB request was counted, then `processFilm` threw. Letterboxd Catalog reads were skipped for the whole window by the diary-class cooldown (ADR 0260). The throw was not classified as transport, so the 72 h fallback clock did not start and `failure_class` stayed null.
2. **Backoff missed the 10-minute ceiling.** `deferFilm` uses `DEFER_MINUTES` `[1, 5, 15, 60]`. Three throws across ticks produced `retry_at` 15 minutes after `g1550` (04:56 Madrid). `g1549` started 23 seconds before the 5-minute retry, so `addressed=0`. The 15-minute tier is after 04:42:01.
3. **Person skip held.** `#1858` kept `personSignals=0`. The miss is the backoff hole, not Person-inbox precedence.

A classified transport outcome without `immediate` would also miss: `transportDelayMs` is 15 min · 2^(streak−1).

## Fix (code, inert until deploy)

- Outstanding Watchlist first-core (no usable core): a transport outcome sets `retry_at` to now (`afterOutcome` `immediate`), whether this pick used `parts:['core']` or was an ordinary live re-pick of the same Film, unless `cooldownUntil` is later. An uncaught `processFilm` error uses `deferFilm({nextTick:true})` (`retry_at` now). After that transport the Film is skipped for the rest of the run so production (`maxFilms` Infinity) cannot clobber `retry_at` with 15 min · 2^(streak−1). The next C1 tick can fetch again inside the ten-minute clock. Ordinary Films keep 1/5/15.
- A throw from a source fetcher after `send()` is classified as `transport` `network_error`, so it no longer escapes into the 1/5/15 ladder on Watchlist first-core.

Offline proof: `tests/catalog-enrichment-universal.mjs` (one-shot TMDB error then `film_metadata` before the 10-minute fixture clock; persistent TMDB throw keeps `retry_at` at now under `maxFilms` Infinity) and `tests/catalog-enrichment-plan.mjs` (`immediate` vs cooldown). Contract: [catalog-enrichment](../../reference/domain/catalog-enrichment.md) O-2a and reactive deferral.

## Out of this delivery

No Watchlist edit, forced Sync, flag, production write, merge authorization, or card move. Independent review and exact-HEAD CI remain the merge gate. AIR-697 stays a separate card.

Letterboxd-first (ADR 0211) still withholds TMDB fill while Letterboxd is pending transport and the 72 h clock has not elapsed. When Catalog Letterboxd is skipped for a live diary cooldown across the whole ten-minute window, next-tick TMDB retry alone cannot write `film_metadata` for a dual-anchor Film. That residual is not amended here; the 16:30 Madrid dual-anchor miss is the successor slice ([first-core TMDB fill](air-815-d7-c1-first-core-tmdb-fill-2026-12-22.md)).
