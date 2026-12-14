# AIR-937 Finds memory — 14 Dec 2026

Offline comparison of the Finds route after the S9a cutover (`#1530`, squash `8db7f90b`) with the route immediately before that commit. No production read or write.

## What changed at the cutover

`GET /api/catalog/available` already built the answer from the programme, the projected catalog, the Watchlist, the view index and the metadata map, and on the scoped prediction path it walks that catalog twice. After the cutover it also paints titles (`presentAvailableTitles` / `applySurfaceTitles`) and closes the prediction, metadata and Watchlist fences again, then serializes the answer. Those steps are awaits. Until this fix the composition maps stayed referenced for the whole of that I/O.

The same reader already records why that matters: a long CPU or I/O stretch that keeps the large objects alive lets overlapping requests pass the Worker memory limit (`catalogMetadataFromD1`, the quadratic identity scan). Production on Worker `0ea67353` returned `exceededMemory` / HTTP 503 (`error code: 1102`) for Finds. That body is the platform limit, not a typed title refusal. Telemetry was not treated as proof of completeness.

## Local retention check

A Node heap measurement (`--expose-gc`) of a synthetic production-shaped set — 12 000 catalog records of which 500 are full airing films, 400 programme films, 400 Watchlist films, a 12 000-entry view index and a metadata map — sat about 19 MB above an empty heap while those maps were held, and the answer JSON was about 373 000 characters. The isolated maps are not themselves a 128 MB document. The cutover's extra cost is their lifetime across the title reads and the second fences, beside a second concurrent request that still holds its own copies.

## Fix

`catalogAvailableRoute` drops the catalog, programme, Watchlist, view index, metadata, profile, freshness and title-exclusion maps after the answer exists and before `finishAvailableAnswer`. The answer, the title read, the closing fences and the final title-marker observation are unchanged. Eligibility, authority and title semantics are unchanged. No new cap, cache or limit.
