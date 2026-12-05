# AIR-792: read-only inventory of `events/items/`

5 December 2026 (UTC). Owner-approved read-only brief (ADR 0240 decision 8, H0). Aggregates only: no object body, key, id or digest is reproduced here. Nothing was imported, written, staged or published, and no flag, schedule or Access setting was touched.

This is the H0 inventory. It is **not** the H1/H2 manifest pass and it is not parity: no freeze was applied and the numbers describe one observed moment. The measurements below are of the **raw stored JSON**. They are a strong planning input for the observed history; the **mapped (normalized) admission check** against the publisher's validation belongs to AIR-793, which owns the complete actual-shape mapping and offline parity.

## Method

- Bucket `iptv`, prefix `events/items/` only. The bucket-scoped Object Read key (`R2_SNAPSHOT_*`, values never printed) through the existing `createReadOnlyClient` of `scripts/r2-snapshot-export.mjs`: GET and HEAD semantics only, `strictListing`, **zero automatic retries**.
- Pass 1: one complete strict `ListObjectsV2` pass (3 pages).
- Pass 2: one conditional `GET` of **every** listed object (`If-Match` the listed ETag), concurrency 8, one object in memory at a time per worker, then a closing complete list compared with pass 1 for new, absent and changed keys.
- A follow-up read of the two keys of each of the three multi-key identities (6 more `GET`s, same prefix, same conditions) to describe which fields differ. Field names only.
- Cost at R2 Standard list prices: 6 list requests (Class A) and 2,108 `GET`s (Class B), below USD 0.001 before any free allowance. Elapsed: list 2.3 s, body pass 71.8 s. That is **R2 acquisition time at concurrency 8, not D1 import throughput**.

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

The pass-1 to closing-list window was about three minutes. Zero drift in that window says nothing about the historical overwrite rate or about stability at any other time. The removal and repair paths below legitimately overwrite objects on the same key.

## Raw size, types and shapes

- Object size: min 122 B, p50 544 B, p90 2,125 B, p99 2,867 B, **max 3,127 B**. 1,531 objects are under 1 KiB, 571 are 1 to 10 KiB, none is larger.
- Types (10): `enrichment` 1,197, `discovery` 533, `watchlist` 105, `ratings` 70, `started` 67, `epg` 66, `catalog_enrichment` 44, `canonical_producer` 15, `catalog_posters` 3, `unstarted` 2. No object lacks a `type`.
- 40 distinct (type, top-level field set) shapes. No shape has a top-level `refs` or `sources` key: legacy objects carry no typed children, so any ref or source an import derives is a **mapping result, not a stored count**.
- The largest single top-level value is an `enrichment` `details` value of 1,917 B.

## Keys and identities

- All 2,102 keys match `events/items/<13 digits>-<id>.json`. In every object the body `id` equals the id in the key, and the body `at` reproduces the 13-digit key time.
- Longest id: 63 characters. **0 ids over 120, 0 over 160.** No exception row is needed for the legacy id bound.
- **3 ids sit under two keys each, with different content (conflict candidates, not aliases).** All three are `enrichment` Events; each pair has equal size (890, 471, 471 B); the pair differs only in time fields (`at` in group 1; `at`, `startedAt` and `finishedAt` in groups 2 and 3), with key times 22.9 s, 54.7 min and 56.1 min apart. 0 pairs have identical content. Per ADR 0240 decision 8 each needs a recorded owner disposition at import; none is proposed or implied here. So 2,102 physical objects are **2,099 logical ids**; the final parent count depends on those dispositions.

## Mapping families (from the retained aggregates)

Only the aggregates above were retained, and the first pass measured array lengths at the top level only. **Not retained or measured:** the length of any array or group nested inside an object, the content of `ratings` and `catalog_enrichment` nested objects, and whether a typed source would be derived for any type. Where that matters the table says unknown.

| Type (objects, max raw B) | Observed top-level form | Where it maps (ADR 0240 decision 4, `docs/reference/domain/events.md`) | Refs / sources at the maximum |
| --- | --- | --- | --- |
| `discovery` (533, 406) | scalar report fields | typed columns and `details` | none observed |
| `epg` (66, 547) | scalars plus nested `channels` (≤116 B) and `policy` (≤133 B) | `details` | none observed; this prefix holds small EPG Events, which says nothing about the uncapped EPG `watchlist` path |
| `watchlist` (105, 552) | two families: EPG run (53, no `outcome`) and Letterboxd slot (52); top-level arrays `added` (≤4 entries, ≤240 B) and `removed` (≤3, ≤288 B) | arrays to `refs` with role `added` / `removed`; the rest to `details` | at most 7 refs observed in this prefix. An observation, not a cap: ADR 0240 keeps the EPG `watchlist` path uncapped |
| `ratings` (70, 733) | scalars plus nested `details` (≤328 B), `counts`, `coverage`, `diary` (≤96 B), `removal` | `details`; ratings groups (`added`, `updated`, `rated`, `resolved`) map to `refs` | **unknown** (nested groups not retained); see the scenarios below |
| `started` (67), `unstarted` (2) (≤210 B) | scalar plus singleton `film` string (≤108 B) | at most one ref | at most 1 |
| `canonical_producer` (15, 591) | scalars plus `chain` (≤100 B) | `details` | none observed |
| `enrichment` (1,197, 3,127) | scalars plus nested `details` (≤1,917 B) and `snapshot` (≤413 B) | `details` | none observed; no top-level array |
| `catalog_enrichment` (44, 953) | scalars plus nested `provenance` (≤352 B), `bySource` (≤206 B), `counts` (≤180 B) | `details`; whether `bySource` yields typed sources is **unknown** | unknown |
| `catalog_posters` (3, 351) | scalars | `details` | none observed |

## Readers and writers of the prefix (found by search; AIR-793 owns the complete mapping)

- **Reader:** `legacyEventPage` and `shapeListedEvents` in `src/worker.js` (list 20 keys, `loadJSON` each, shape `film`, `added`, `removed`); the merged D1 reader of AIR-782 (`src/event-record-reader.js`, `readFilmEvents` for the Events of one Film) is the target.
- **Writers:** `eventObjectKey` in `src/event-publication.js` and `src/letterboxd-sync.js`, `tickEventKey` in `src/catalog-enrichment-store.js`, `producerEventKey` in `src/canonical-producer-events.js`, the EPG key in `src/epg-orchestration.js`, `eventKey` in `src/catalog-poster-weekly.js`.
- **Mutation of existing keys (the overwrite source):** the removal phase in `src/worker.js` (`removalEventKey`, up to 100 listed objects rewritten with rating references, `withRemovalRatings`), the historical repair scan of `events/items/` in `src/enrichment.js` (`REMOVAL_EVENT_KEY`) and the removal phase of `src/letterboxd-ratings.js` (ADR 0071). The legitimate overwrite paths are classified in the [AIR-546 re-audit](../d1-migration/air-546-mutable-r2-reaudit-2026-11-30.md); this inventory does not re-derive them and shows no per-key overwrite counts.

## Normalized-size scenarios (illustrative and conditional; not bounds)

The publisher (`validate` in `src/event-record-store.js`) checks `INLINE_MAX_REFS` 1,000, `INLINE_MAX_SOURCES` 100, `INLINE_MAX_DETAILS_BYTES` 90,000 on the serialized `details` and `FIELD_BYTES` 80,000 on each mapped text field. The mapper that turns a legacy object into those fields is **not written yet** (AIR-793), so nothing below is a guarantee about the mapped result.

- **Details and fields (scenario).** If normalization only re-serializes the stored JSON and adds no new content, each `details` text and mapped field is part of one object and at most 3,127 B raw. JSON escaping can at most expand a one-byte character 6 times (the control-character case of the AIR-774 probe), which in that scenario gives 18,762 B, against 80,000 and 90,000. Timestamp normalization adds at most 4 bytes. This holds only if the mapper adds nothing else.
- **Refs (observation and scenario).** The **observed** maximum is 7 list entries in a `watchlist` object (4 `added`, 3 `removed`). That is a count of stored entries, **not** a normalized ref count. Scenario: if each mapped ref consumed one distinct JSON leaf of at least 4 bytes, the largest object would give at most 781 refs, below 1,000. The mapper may derive refs differently, so this is an illustration, not a ceiling.
- **Sources (unknown).** No shape carries sources and the mapped source count is unknown. The same leaf scenario gives 781, above the limit of 100, so it neither supports nor refutes `INLINE_MAX_SOURCES`.
- **Conclusion.** For the observed history the raw sizes make a no-staging path a **reasonable planning conclusion** (details and fields with large margin under the scenario above; refs observed far below 1,000). It is conditional on the future mapper. Refs, sources and the final mapped admission check are measured by AIR-793. An oversize Event would still be valid, not an exception row.

## D1 capacity and throughput (illustrative scenarios and unknowns, not upper bounds)

Provider limits reused from ADR 0240 decision 7 and the same-day [AIR-774 probe](../architecture/air-774-events-d1-native-probe-2026-12-05.md) (documentation read 5 December 2026, re-verify at delivery): 2,000,000 B per row, 100,000 B and 100 bound parameters per statement, 1,000 queries per invocation (a batch counts as one), 30 s per query, 10 GB per database. No live D1 proof was made here.

- **Identities and rows (known and unknown).** 2,099 logical ids; 2,102 physical keys (legacy-key or evidence rows depend on the three owner dispositions). Observed list entries: at most 105 × 7 = 735 for `watchlist` and at most 69 `film` singletons for `started`/`unstarted`. The number of mapped child rows for `ratings`, any source rows and the conflict-evidence rows are **unknown**. The leaf scenario would give up to 12,810 `ratings` refs (70 × 183), which is deliberately loose and not an estimate of the real count.
- **Bytes (illustrative scenario).** Assuming raw text 1.91 MB, 0.5 KB of fixed overhead per parent, 0.5 KB per child, alias or evidence row, about 18,000 rows before indexes and a storage multiplier of 3 for the unknown index set of `0059`, the order is tens of MB, which is small against 10 GB. These assumptions are unverified and the figure omits source rows, so it is **not an upper bound**.
- **Statements and invocations.** Under the accepted H1 per-object admission and manifest contract, one batch per object means about 2,102 admission batches (about 2,099 logical) **before** manifest and readback queries. At 1,000 queries per invocation that is at least three invocations in any Worker-based execution, so the import needs bounded, resumable invocations. The actual transport, batching and throughput are not designed or measured here; AIR-793 owns them. The 71.8 s above is R2 acquisition only.
- **Memory.** One object is at most 3,127 B and the whole corpus is 1.9 MB, so a bounded-memory reader is not a constraint. This is a corpus statement, not a design.

## What this does not show

- The historical maximum above is not a bound on future producers. The **blocking delivery gate stays**: an uncapped EPG `watchlist` Event or a prediction outbox Event (ADR 0240 decision 7; `docs/reference/domain/events.md`) needs its own size distribution and a D1 proof, or the staging protocol, before it is admitted (AIR-786, AIR-789, AIR-793). The legacy prefix holds neither shape at scale.
- Not read: `events/pub/`, any outbox, any other prefix. The Film-page production-size measurement is a separate scope.
- One list moment: no inference about overwrite frequency, snapshot stability or completeness at import time. H1/H2 still need complete manifest passes and the final fence.
- The conflict dispositions of the three candidate identities remain owner decisions at import.
- Earlier baselines are not repeated: [AIR-379](../watchlist-removal-ratings-air-379-2026-11-10.md) read 516 Events on 10 November 2026.

## Consequence for the next cards

Input for AIR-793 and the L3 plan: a small corpus (2,102 physical objects, 2,099 logical ids, 1.9 MB), uniform keys, ids and timestamps, three conflict candidates needing owner dispositions, and a raw-size no-staging planning conclusion, conditional on the future mapper, that AIR-793 confirms against the real mapping (typed sources, nested ratings groups, per-reader behaviour, offline parity). The inventory used a throwaway local script; the evidence is the method above and can be repeated with `createReadOnlyClient`.
