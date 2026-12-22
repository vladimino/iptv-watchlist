# AIR-815 D7: Watchlist first-core TMDB fill while Letterboxd is pending (16:30 Madrid 22 Dec 2026)

22 Dec 2026. Read-only production diagnosis of the 16:30 Madrid Letterboxd Sync after #1877, then an offline drain-order fix. No production write, flag, Scheduled Task, Access change, forced Sync, or Catalog Enrichment kick. Cards: [AIR-815](https://trello.com/c/tUbTyFQe), [AIR-697](https://trello.com/c/hgcBWBXg). Clock: [ADR 0232](../../adr/0232-watchlist-discovery-handoff-and-acknowledgement.md) from `letterboxd_slot.closed_at`. Prior slices: [C1 Person-inbox drain order](air-815-d7-c1-drain-2026-12-21.md), [C1 Person skip after backoff](air-815-d7-c1-backoff-2026-12-21.md), [C1 first-core next-tick retry](air-815-d7-c1-core-fetch-retry-2026-12-22.md). Live observation notes: Project store `internal/air-815-d7-natural-sync-1630-22dec.md` and `internal/air-815-d7-1630-22dec-t0.md`.

**Verdict: #1877 held (`retry_at=now`, skip-rest-of-run, `personSignals=0`). Identity and discovery handoff of version 37 passed inside ten minutes. Usable core did not.** Slot `2026-12-22T1630` `closed_at` 16:32:08 Madrid. Letterboxd Catalog returned transport on every C1 tick; TMDB returned 200; ADR 0211 still withheld TMDB fill until 72 h of Letterboxd transport, so `film_metadata` never wrote before the 16:42:08 ceiling.

This page does not close AIR-815 or AIR-697. Natural three-case acceptance still waits on a later ordinary Sync after this change is deployed. No forced Sync.

## Pins (diagnosis)

| Item | Observed |
| --- | --- |
| Slot | `2026-12-22T1630`, `closed_at` 2026-12-22T15:32:08.723Z (16:32:08 Madrid) |
| D7 ceiling | 16:42:08 Madrid. Observation 16:42:54 Madrid |
| Add | LID `snm0` Fast Forever (2028) → `film:tmdb:755679` (new). Watchlist v37 |
| Identity | PASS 16:31:10 Madrid, before close. Trusted LID `snm0`, TMDB `755679` |
| Handoff | `discovery_handoff` version 37 `done` 16:35:29 Madrid, watermark 37 |
| Serving Worker | `52959ad6` 100% (PR #1906) at diagnosis. Assignment pin `bcc60329` / #1884 was stale; #1877 (`7f9a3bbf`) is in that build |
| At ceiling | no `film_metadata` / poster; core letterboxd `due` since 16:31:43, `transport_streak=10`, `pending_since` 15:31:43.641Z, `retry_at` 16:42:00 Madrid; core tmdb `due` streak 0, `retry_at` null, `updated_at` 15:42:00.935Z. No shows, no `last_airing`, no typed absence. Ack `metadata_pending` |
| Diary cooldown | `letterboxd:diary` until 16:46:02 Madrid. Isolation `on`, mode `enforce`. Catalog `boxd.it` is the `general` class and was **not** skipped (`cooldownSkips=0`) |

## Ticks

| Tick | Window (UTC) | Stop | personSignals | addressed | errors / deferred | notes |
| --- | --- | --- | --- | --- | --- | --- |
| `g2082`–`g2089` | 15:32–15:41 | (drain) | 0 | 1 | 0 / 0 | Letterboxd requests=1 transport=1; TMDB requests≥1 transport=0. `g2082` `failedStatements=2` |
| `g2090` | started 15:41:57 | still `started` | — | — | — | lease held at observation; out of this delivery |

Drain order held. The miss is core not written, not Person inbox.

## Mechanism

1. **#1877 worked.** Outstanding first-core used `afterOutcome` `immediate` (`retry_at` now). Letterboxd `transport_streak` reached 10 inside the ten-minute window. Skip-rest-of-run held. Person stayed `personSignals=0`. `retry_at` 16:42:00 Madrid is the last immediate retry (around `g2090`), not the diary cooldown (16:46) and not 1/5/15.
2. **TMDB fill stayed blocked on Letterboxd (ADR 0211).** `decideCore` treats Letterboxd transport as `pending` and, with a Letterboxd anchor and no recorded agreement, waits (`waiting_for_agreement` / `waiting_for_precedence`) until `fallbackElapsed` (72 h of `pending_since`). TMDB 200 every tick therefore produced **zero units** on the addressed Film. Isolation `on` meant Catalog sent a real `boxd.it` request every tick that returned transport; this is not a diary-class skip of the catalog fetch (ADR 0260).
3. **The 04:30 residual of #1877 is this hole.** That delivery's offline tests used TMDB-only Films (`hasLetterboxdAnchor` false), so next-tick TMDB retry wrote `film_metadata`. A dual-anchor Watchlist add cannot.

Not ordinary 1/5/15 backoff, not diary cooldown skip of Catalog, not Person inbox, not skip-rest-of-run eating the TMDB fetch (both sources were asked in the same pick). Class: TMDB-fill blocked on Letterboxd for Watchlist first-core.

## Fix (code, inert until deploy)

- Outstanding Watchlist first-core (no usable core): `decideCore({firstCore:true})` treats Letterboxd as transport-unavailable for the 72 h fallback as soon as `pending_since` exists or this tick classified it as transport. A successful TMDB observation may write (`fallbackFill`, `unconfirmedAgreement` when agreement is still open). Ordinary Films keep 72 hours. A local stop, a failed source and a known disagreement still grant no fallback.
- `processFilm` passes the existing `firstCore` flag into that planner call. No new flag, table, writer or ADR. Reversible: drop the flag argument and the first-core branch.

Offline proof: `tests/catalog-enrichment-plan.mjs` (first-core fill vs 72 h, this-tick transport, local stop, failed source) and `tests/catalog-enrichment-universal.mjs` (dual-anchor Watchlist add, Letterboxd 503, TMDB 200, `film_metadata` inside the 10-minute fixture clock; ordinary dual-anchor without first-core still waits). Contract: [catalog-enrichment](../../reference/domain/catalog-enrichment.md) Fill-only precedence and D7.

## Out of this delivery

No Watchlist edit, forced Sync, flag, production write, merge authorization, or card move. Independent review and exact-HEAD CI remain the merge gate. AIR-697 stays a separate card. AIR-818 / AIR-819 are not started. Hung tick `g2090` is out of scope.

Natural three-case acceptance still needs an ordinary Letterboxd Sync after this change is deployed.
