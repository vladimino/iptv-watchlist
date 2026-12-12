# AIR-928: read-only inventory of the technical Catalog Enrichment per-tick Events cohort

12 December 2026 (UTC). Offline preparation under the owner decision of 11 December 2026 recorded on [AIR-928](https://trello.com/c/hrNpgTQ9) and [AIR-927](https://trello.com/c/E0KJgZg5): the technical per-tick `catalog_enrichment` Events leave the journal and are not carried into D1. Aggregates only: no key, id, etag, digest or body appears here. **Nothing was deleted, written, imported, published, switched or re-run**; no flag, Scheduled Task, lease or Access setting was touched. This is a point-in-time measurement of a cohort that was **still growing** during the run; it is not the exact delete manifest and grants no delete authority (see [What this does not show](#what-this-does-not-show)).

## Method

- Tool: `scripts/events-per-tick-inventory.mjs` (`events-per-tick-inventory/1`) with the pure classifier `src/events-per-tick-cohort.js`, offline-tested by `tests/events-per-tick-cohort.mjs`. The tool has no write command: any flag other than `--dir`, `--r2` and `--out-file` is refused before a source is opened, and the exact per-object facts go only to a local file that must be outside the repository.
- R2: bucket-scoped Object Read key through the existing `createReadOnlyClient` (GET/HEAD semantics, strict listing, **zero retries**). One complete strict listing of `events/items/` and of `events/pub/`, one conditional `GET` (`If-Match` the listed ETag) of **every** listed object, a closing complete listing compared with the first. Elapsed about 3 minutes.
- D1: production `iptv` (identity verified by `describe` before any query) through the existing `readBatch` of `scripts/d1-adapter.mjs`, which accepts `SELECT` only and fails if a read reports `rows_written`. Six aggregate statements over `event_record`, `event_import_manifest`, `event_publication` and `event_authority`.
- Classification is by the **parsed object**, never by key prefix or card text. `type` alone proves nothing because the episode report of [ADR 0233](../../adr/0233-catalog-enrichment-episode-report.md) reuses `type: catalog_enrichment`. An object is `per_tick` only when it has the exact field set of `tickEvent` (`src/catalog-enrichment-store.js`), a terminal `outcome`, object `counts` and `bySource`, no `details`/`report` field, no `ceep-` id, and a key that agrees with the body on id and time (and, for `events/pub/`, on the `pub: 2` marker). A `ceep-` id or a `transition`/`final` report marker is `episode_report` and is kept. Everything else of that type is `ambiguous` and is never part of a delete set.

## R2 result

| Measure | Value |
| --- | --- |
| Objects listed and read (`events/items/` + `events/pub/`) | 4,961 and 4,961 (4,343,305 B) |
| Gone (`404`) / changed since listing (`412`) | 0 / 0 |
| Closing listing against the first | new **2**, absent 0, changed 0, unchanged 4,961 |
| Class `per_tick` | **2,742** objects, 2,407,267 B (737 to 957 B each); every one a distinct body |
| Class `other_type` | 2,219 (untouched) |
| Class `episode_report` / `ambiguous` / `unreadable` | 0 / 0 / 0 |
| Objects under `events/pub/` | 0 (every object is in `events/items/`) |
| Ids present under more than one layout | 0 |
| Time range of `per_tick` | 2026-11-28T09:44Z to 2026-12-12T08:41Z |

Per-tick objects by UTC day: 28 Nov 32, 29 Nov 6, 30 Nov 6, then **none from 1 to 8 Dec**, then 9 Dec 306, 10 Dec 825, 11 Dec 1,221, 12 Dec 346 (up to 08:41). In the 24 hours before the last object there were 1,230 (median interval 58 s, maximum 433 s). **The cohort is not a small legacy residue: about 98% of it was written since 9 December, at a rate near 50 objects an hour, and it was still being written when the closing listing ran.** This is the publication [AIR-927](https://trello.com/c/E0KJgZg5) must stop; no cutoff exists until it has and its cessation is proven.

## D1 result (authority and what is already imported)

| Measure | Value |
| --- | --- |
| Events authority marker | `r2`, generation 0 (archive rows are invisible to every reader) |
| `event_record` rows | 2,178, all `origin = archive`, 0 `live` |
| `catalog_enrichment` rows in `event_record` | **44**, all archive, 2026-11-28T09:44Z to 2026-11-30T21:50Z |
| of which episode reports (`ceep-` id) | 0 |
| `catalog_enrichment` rows in `event_publication` | 0 |
| `event_import_manifest` | 2,178 `imported`, 3 `evidence` (2,181, the AIR-795 stable-pass total) |

The 44 imported rows match the 44 oldest `per_tick` objects in R2 (the 28 to 30 November group) in count and in the first and last occurrence time to the millisecond; the exact id correspondence is part of the delete manifest step, not shown here. **The other 2,698 per-tick objects are not in D1.** They exist only in `events/items/` and would be imported by any further listing/read/apply pass that is not taught to exclude them.

## Consequences for the cards

1. **Exclusion must land before any further import pass.** The AIR-795 driver and mapper (`scripts/events-history-import-production.mjs`, `src/event-history-import.js`) have no notion of this cohort. A verification or final pass (AIR-720, [#1434](https://github.com/vladimino/iptv-watchlist/pull/1434), [#1449](https://github.com/vladimino/iptv-watchlist/pull/1449)) run today would import about 2,700 technical rows into immutable D1 tables from which they cannot be removed (next point). This is the urgent coordination item.
2. **The 44 already-imported rows have no lawful removal path in the current schema.** `event_record`, `event_ref`, `event_source`, `event_legacy_key` and the import manifest/exception/disposition tables refuse `DELETE` (and `UPDATE`) by unconditional trigger, and the manifest `state` and the disposition `decision` enumerations have no value for an excluded object. The card forbids bypassing the triggers and editing the schema as a side effect, so how the 44 are dispositioned is a material design choice (see the Trello handoff), not an implementation detail.
3. **R2 cleanup of the unindexed cohort is independent of D1.** All 2,742 objects are plain `events/items/` objects with no `event_publication` row, so the simple R2 deletion the card allows to proceed without waiting for C2 has no index-linked payload to orphan. The 44 are the only objects whose bodies a D1 archive row refers to by legacy key; deleting their R2 bodies belongs to the same decision as their D1 disposition.

## What this does not show

- Not the delete manifest and not a cutoff. The cohort grew by at least 2 objects during the run, so counts are a moment, not a freeze. The exact manifest (key, id, ETag, body digest, size per object, before-image backup, recovery) is produced by the same tool into a local file and re-taken after AIR-927 is Done and its cessation is proven, including every late tick up to the cutoff.
- No proof that every legacy pinned writer has stopped; that is the AIR-927 acceptance.
- Episode-report and other-type objects were classified but are out of scope by construction; `other_type` was not inspected beyond its `type`.
- Nothing here authorizes a live `DELETE`; the card does not, and the exact manifest needs its own independent review and owner GO.
