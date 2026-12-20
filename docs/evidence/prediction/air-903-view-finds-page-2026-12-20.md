# AIR-903: GET `/api/enrichment/view` remaining cost after the members bound is programme+watchlist IN

> Historical sample. See [evidence registry](../README.md) for context. Not a production authorization.

Read-only. After Worker **1555** / squash-merge of #1776 (members IN, no `overlayFactView`). No Worker write, no flag, no Stage flip. Access token kept.

## Probe (Europe/Madrid)

| GET | When | Result |
| --- | --- | --- |
| `/api/enrichment/view` | after deploy of #1776 on Worker 1555 | HTTP **200**, **14921–15471 ms**, **768** films. Real JSON, not stubs |

Prior: Worker 1554 / `57996e75` view GET **24882 ms**, **4547** films (`overlayFactView` of every fact-bearing `ratings_view` row).

## Mechanism

#1776 stopped `overlayFactView` on this GET. Overlay of sealed programme members + published watchlist + current lids + verified movie TMDB holders of those lids is the remaining ~768 keys and ~15 s. Finds `GET /api/catalog/available` already bounds overlay to `readFindsPage` then PK `IN` of that catalog page (`LIMIT` 16, current filters). Watchlist and programme members are SQL EXISTS before `LIMIT`, so they are not overlay keys.

## Verdict

Bound `GET /api/enrichment/view` overlay to the same filtered page as `/api/catalog/available` (~16), not all members. Honor current filters (channel, genre, credits, period/lastChance, floor). `started` / rewatch / minActual is an empty page, as on Finds. Footer still pages `overlayFactView` for collection totals. GET `/api/programme` stays the completed read. On-page ratings and predictions stay real, not stubs.
