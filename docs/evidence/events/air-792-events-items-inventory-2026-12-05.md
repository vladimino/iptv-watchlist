# AIR-792: read-only inventory of `events/items/`

5 December 2026 (UTC). Owner-approved read-only brief (ADR 0240 decision 8, H0). Aggregates only: no object body, key, id or digest is reproduced here. Nothing was imported, written, staged or published, and no flag, schedule or Access setting was touched.

This is the H0 inventory. It is **not** the H1/H2 manifest pass and it is not parity: no freeze was applied and the numbers describe one observed moment.

## Method

- Bucket `iptv`, prefix `events/items/` only. The bucket-scoped Object Read key (`R2_SNAPSHOT_*`, values never printed) through the existing `createReadOnlyClient` of `scripts/r2-snapshot-export.mjs`: GET and HEAD semantics only, `strictListing`, **zero automatic retries**.
- Pass 1: one complete strict `ListObjectsV2` pass (3 pages).
- Pass 2: one conditional `GET` of **every** listed object (`If-Match` the listed ETag), concurrency 8, one object in memory at a time per worker, then a closing complete list compared with pass 1 for new, absent and changed keys.
- A follow-up read of the two keys of each of the three multi-key identities (6 more `GET`s, same prefix, same conditions) to describe which fields differ. Field names only.
- Cost at R2 Standard list prices: 6 list requests (Class A) and 2,108 `GET`s (Class B), below USD 0.001 before any free allowance. Elapsed: list 2.3 s, body pass 71.8 s.

## Coverage

| Measure | Value |
| --- | --- |
| Objects listed (pass 1) and read | 2,102 and 2,102 |
| Total bytes | 1,913,278 (read bytes equal listed bytes) |
| `404` (absent at read) / `412` (changed since listing) / other errors | 0 / 0 / 0 |
| Content-Length differs from the listed size | 0 |
| Not valid UTF-8 / not valid JSON | 0 / 0 |
| ETag equals the MD5 of the body | 2,102 (single-part objects; an ETag is version evidence, not a content digest) |
| Closing list: new / absent / changed since pass 1 | 0 / 0 / 0 (2,102 unchanged) |

The pass-1 to closing-list window was about three minutes. Zero drift in that window says nothing about the historical overwrite rate or about stability at any other time.

## Size, types and shapes

- Object size: min 122 B, p50 544 B, p90 2,125 B, p99 2,867 B, **max 3,127 B**. 1,531 objects are under 1 KiB, 571 are 1 to 10 KiB, none is larger.
- Types (10): `enrichment` 1,197, `discovery` 533, `watchlist` 105, `ratings` 70, `started` 67, `epg` 66, `catalog_enrichment` 44, `canonical_producer` 15, `catalog_posters` 3, `unstarted` 2. No object lacks a `type`.
- 40 distinct (type, top-level field set) shapes. The largest single top-level value anywhere is an `enrichment` `details` value of 1,917 B. The largest per-type object: `enrichment` 3,127 B, `ratings` 733 B, `catalog_enrichment` 953 B, every other type under 600 B.
- The only top-level arrays are `added` (at most 4 entries) and `removed` (at most 3), both in `watchlist`. The legacy `epg` Events (at most 547 B) and `watchlist` Events (at most 552 B) in this prefix are small, capped records.

## Keys and identities

- All 2,102 keys match `events/items/<13 digits>-<id>.json`. In every object the body `id` equals the id in the key, and the body `at` reproduces the 13-digit key time. No key has another shape.
- Longest id: 63 characters. **0 ids over 120, 0 over 160.** No exception row is needed for the legacy id bound.
- **3 ids sit under two keys each, with different content (conflict candidates, not aliases).** All three are `enrichment` Events; each pair has equal size (890, 471, 471 B); the pair differs only in time fields (`at` in group 1; `at`, `startedAt` and `finishedAt` in groups 2 and 3), with key times 22.9 s, 54.7 min and 56.1 min apart. 0 pairs have identical content. Per ADR 0240 decision 8 each needs a recorded owner disposition at import; none is proposed or implied here.

## Mapping against the inline bound

| Bound (`src/event-record-store.js`) | Value | Largest observed in `events/items/` |
| --- | --- | --- |
| `INLINE_MAX_REFS` | 1,000 | at most 7 list entries in any Event (`watchlist` 4 added plus 3 removed) |
| `INLINE_MAX_DETAILS_BYTES` | 90,000 | 3,127 B whole object, 1,917 B largest single value |
| `FIELD_BYTES` | 80,000 | 1,917 B |

No object in this prefix is near any inline bound, so **no valid legacy Event here needs the exceptional staging path of ADR 0240 decision 7**. An oversize Event would still be valid (not an exception row, not dropped).

## D1 capacity estimate (estimate, not proof)

2,102 archive `event_record` rows with at most 7 reference rows for each of 105 `watchlist` Events (about 735 at most) plus whatever the importer maps from `ratings` and `canonical_producer` fields. Total stored text is under 2 MB before indexes. This is orders of magnitude below any D1 row, statement or database limit. It is an arithmetic bound over observed sizes; **no D1 sizing experiment was run** and none is implied.

## What this does not show

- The historical maximum above is not a bound on future producers. The **blocking delivery gate stays**: an uncapped EPG `watchlist` Event or a prediction outbox Event (ADR 0240 decision 7; `docs/reference/domain/events.md`) needs its own size distribution and a D1 proof, or the staging protocol, before it is admitted (AIR-786, AIR-789, AIR-793). The legacy prefix holds neither shape at scale.
- Not read: `events/pub/`, any outbox, any other prefix. The Film-page production-size measurement is a separate scope.
- One list moment: no inference about overwrite frequency, snapshot stability or completeness at import time. H1/H2 still need complete manifest passes and the final fence.
- Earlier baselines are not repeated: [AIR-379](../watchlist-removal-ratings-air-379-2026-11-10.md) read 516 Events on 10 November 2026; the legitimate overwrite paths are in the [AIR-546 re-audit](../d1-migration/air-546-mutable-r2-reaudit-2026-11-30.md).

## Consequence for the next cards

Input for the import tool and the L3 plan: the legacy corpus is small (2,102 objects, 1.9 MB), mechanically uniform (keys, ids and timestamps all consistent), and has 3 conflict candidates that need owner dispositions. No exception for id length, size or encoding was observed. The inventory was run with a throwaway local script; the evidence is the method above and can be repeated with `createReadOnlyClient`.
