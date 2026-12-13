# AIR-881: durable facts for first-generation interrupted recovery (read-only, 9 December 2026)

[AIR-881](https://trello.com/c/blyeiGNq) · captured 9 December 2026 between 07:40 and 08:50 UTC. Read-only SELECTs on the production D1 database `iptv` through the Cloudflare API connector, plus a read of `main` at `831afdb`. No chunk, sync, TMDB call, retry, lease or budget reset, rollover, flag, Task, Access or cron change, migration, or D1/R2 write was made. Payload text is not reproduced; only identities, timestamps and counts are.

This is a dated observation of one programme run. It is the evidence behind [ADR 0251](../../adr/0251-first-generation-interrupted-recovery-proof.md) and is not runtime authority: the live state is always read from the authorized live sources.

## What is stored for the interrupted series

| Record | Value read |
| --- | --- |
| `discovery_authority` | `programme_run_id` and `published_programme_run_id` both `11bfd05f-3981-4f6c-8a48-bfa7aa64cb46`; `mode`/`cutover` `d1`/`open`; `generation` 405047 |
| `discovery_status` (singleton) | `programme_run_id` `bc11a1c5-1a16-4be7-a60d-b8b5387f0021`, hop `b21468b8-6f75-4659-817f-1871ab3068d2`, `startedAt` 2026-12-08T03:10:55.665Z, `finishedAt` 2026-12-08T03:12:05.783Z, stage `complete` |
| `discovery_checkpoint` (singleton) | same run, same hop, `generation` 404844, `at` 2026-12-08T03:12:05.783Z. Written in the same fenced batch as the status ([`writeStatus`](../../../src/discovery-authority.js)) |
| `discovery_continuation` | run `11bfd05f…`, hop `7de140be-ae4b-4428-896c-0e963561f626`, `at` 2026-12-08T16:23:08.215Z, `paused`/`interrupted`, `interruptions` 2, `remainingChunks` 12 |
| `discovery_workflow` | run `11bfd05f…`, instance `discovery_11bfd05f39814f6c8a48bfa7aa64cb46_1`, `series` 1, `stopped`/`interrupted`, `updatedAt` 2026-12-08T16:26:02.753Z |

Reading: the status and checkpoint singletons still name the previous generation, so no chunk of the current generation has reached a status write (a current-generation status write replaces both singletons). That is a consequence of the storage shape, not of a counter or of the best-effort R2 diagnostics ring.

## Publication rows

`published_epg_generation` keeps one row per published generation (36 rows at capture). For the two generations involved:

| Run | `phase` | `published_at` (scan clock) | `created_at` (stamp) |
| --- | --- | --- | --- |
| `bc11a1c5…` (previous) | published | 2026-12-07T16:00:57.006Z | 2026-12-07T16:02:39.249Z |
| `11bfd05f…` (current) | published | 2026-12-08T16:17:05.170Z | 2026-12-08T16:18:41.480Z |

Provenance of `created_at`, from the code at `831afdb`: the only `INSERT INTO published_epg_generation` in `src/` is `commitPublish` ([`src/published-epg.js`](../../../src/published-epg.js), line 506), which writes `created_at` as the commit `stamp` in the same fenced batch as the pointer move. That is a property of the code, not of a stored row: a row does not prove which writer produced it, so no row's `created_at` is treated as a native commit time. The only `UPDATE` of the table in `src/` sets `payload_sha256` (replace commit, line 536); `phase`, `published_at` and `created_at` are not rewritten. `published_at` is the scan clock and precedes the real publication.

Distribution of `created_at − published_at` over all 36 rows: 35 rows lie between 1.2 and 133.9 minutes (the current run 1.6, the previous 1.7); the earliest row (`71820185…`, 2 November) is 857 minutes. It is the only row that does not look like a plain `commitPublish` stamp. Every row has `created_at` not earlier than `published_at`, both 24-character timestamps. Whether the earliest row was written by an import or backfill is not established from these reads; ADR 0251 therefore treats every `created_at` as unproven, uses the earlier of the two stamps as its bound (a later or imported `created_at` can only tighten it), and refuses a row whose stamps contradict each other.

Gap between the previous status and the current generation: the previous generation's last status finished 13 h 5 min before the current `published_at`.

## Catalog read size (preflight, corrected)

The preflight catalog read is the projected path: [`src/discovery.js`](../../../src/discovery.js) line 1037 passes `project: catalogIndexProjection` and `fields: CATALOG_INDEX_FIELDS`, and `readCatalog` ([`src/discovery-authority.js`](../../../src/discovery-authority.js)) then selects `json_extract` columns only, not `payload_json`.

| Aggregate over `discovery_admission WHERE state='current'` | Value |
| --- | --- |
| rows | 14,109 |
| projected text (key columns plus the nine projected fields) | 3,482,156 bytes (about 3.5 MB), plus small type columns |
| largest `aliases` plus `movieTitles` on one row | 2,879 bytes |
| full `payload_json` (not what preflight returns) | 25,255,471 bytes; largest row 4,724 bytes |
| rows read / duration of the projected aggregate | 14,275 / about 1.06 s |

An earlier note on AIR-881 quoted the 25.3 MB full-payload figure as the preflight response size; that was wrong for this query and is withdrawn. The projected response is far below D1's 50 MB result cap. D1 still scans the full payload to evaluate `json_extract`, so execution time on the D1 side remains a candidate, not an established cause.

## What these reads do not establish

- Which operation and limit ended the two first chunks (`select`, `catalog` or `hydrate`, or a binding, response, SQL-size or runtime limit). The diagnostics delivered in [PR #1387](https://github.com/vladimino/iptv-watchlist/pull/1387) (`op`, `opUsage`, `phaseUsage`, `requests`, `d1Queries`) may narrow it at the next death; a named operation does not by itself establish the root cause.
- Whether the earliest publication row came from an import.
- That the dying hop wrote nothing before it died: the recovery contract does not rely on it ([ADR 0250](../../adr/0250-interrupted-recovery-prior-settled-proof-and-held-reevaluation.md) decision 2).
