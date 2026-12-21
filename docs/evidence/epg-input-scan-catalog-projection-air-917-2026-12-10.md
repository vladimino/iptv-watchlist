# EPG input scan: projected catalog on a sealed publication (AIR-917)

Date: 10 December 2026 (UTC). Status: offline measurement and the delivered change; no production run, read or write.

## Why this span

The 10 Dec 2026 production attempts were killed (`Worker exceeded memory limit.`) before `seal_stage` finished in every case where the telemetry allows a placement: three inside the seal plan, one 30.8 s after `epg_input_scan` exit with no `seal_stage` enter, one inside `epg_input_scan` itself (enter 17:40:52Z, kill 17:41:29Z, no exit). The earlier offline harness (`scripts/epg-path-a-feasibility.mjs`) is seal-only and never measured the input scan. `scripts/epg-scan-feasibility.mjs` does: it runs the real `scanEPG` over a deterministic synthetic feed and a synthetic cached catalog of production size.

## What the scan needs from the catalog

`epgSync` loaded the whole `epg/discovered-films.json` (14,313 films on 10 Dec) for the scan. `scanEPG` reads a catalog-only film for `id`, `tmdbId`, `title`, `original`, `aliases`, `movieTitles`, `year`, `runtime` and `canonicalIdentity` (alias index, slot decision, collision rule, `confirmedTmdbId`) and never emits the record: a catalog-only match becomes a discovery or uncertain entry. A sealed publication does not use the catalog after the scan either (`pending['discovered-films.json']` is deleted before `seal_stage`). That is the projection Discovery already reads (`CATALOG_INDEX_FIELDS`, AIR-746), and the D1 catalog read answers it from columns, without parsing each payload.

## Change

In `epgSync`, when the sealed publication is available and a published generation exists (decided before the scan), the scan loads the catalog with the existing `{project: catalogIndexProjection, fields: CATALOG_INDEX_FIELDS}` read. Fail-safe paths: if the pin is gone before the catalog is rebuilt, or the sealed branch is not taken, the whole catalog is read again and is what the legacy publication receives, exactly as before. The projection is never written. An R2-only catalog (no Discovery authority) ignores the option and behaves as before.

## Measurement

Node proxy (heap + external, `--max-old-space-size=128`, fresh process per run, sampled every 10 ms; not Cloudflare isolate accounting), synthetic feed of 60,000 programmes and 13,940 movie candidates, 290 watchlist films, 14,313 catalog films (7.65 MB of JSON, 3.20 MB projected). 4 rounds of 5 runs per mode, rounds interleaved, one fixed feed clock per round.

| | whole catalog | projected catalog |
|---|---|---|
| peak heap+external, median per round (MiB) | 103.9 / 104.1 / 92.4 / 93.6 | 85.8 / 86.0 / 85.9 / 85.7 |
| peak, worst run (MiB) | 106.0 | 87.3 |
| live set at `scan_inputs` (post-GC, MiB) | 45.3 | 30.0 |
| live set at `scan_done` (post-GC, MiB) | 66.7 | 58.5 |
| scan wall, median (ms) | 1184 to 1347 | 1186 to 1342 |
| runs OOM at 128 MiB | 0 of 20 | 0 of 20 |

Parity: the SHA-256 of the whole scan result (films, coverage, discovery, uncertain, stats) is identical in all 40 runs (`ec451190...`), so the scan answers the same with the projection. R2 operations are unchanged (the same one catalog object or D1 read).

## Limits

- Node heap + external is a proxy. The stand does not model the isolate's base memory or its uncollected garbage, so it fits under 128 MiB in both modes and does not reproduce the production kill. The reduction is a measured change of the proxy, not a proof that production will now publish.
- The catalog record is synthetic (about 560 B/film, index fields about 42 % of the bytes). The real saving depends on the real index share, which production does not log.
- The median peak per round is noisy for the whole-catalog mode (92 to 104 MiB); the projected mode is stable (about 86 MiB). The worst-case reduction (106 to 87 MiB) is the steadier figure.
- This reduces the input-scan and pre-seal span only. The seal plan and archive peaks are unchanged by it.
- Acceptance is the next natural attempt (11 Dec 2026 17:00 Madrid) read from the `epg_memory_boundary` markers of PR #1437, not this document.
