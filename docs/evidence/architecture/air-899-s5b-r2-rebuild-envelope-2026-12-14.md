# AIR-899 S5b-R: rebuild-index reader proof (prepared, run not authorized)

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Direction: [owner comment](https://trello.com/c/dBmAI1Jw#comment-6b1f27c05425871d7d8995a5) (14 Dec 2026, Madrid).
- Date: 14 Dec 2026. Offline preparation only. No production export, shadow, diagnostic walk, repair or fifth run is authorized by this file.
- This is the operator envelope for the next scoped GO. It is not an accepted change to [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md). Writer-readiness conditions in that ADR stay binding, and reader readiness here is not an activation PASS.

## Why not a provider snapshot

Checked against current Cloudflare docs (14 Dec 2026), as recorded on the card:

- A D1 export blocks other requests on that database, and the REST export needs D1 edit access. It is not a non-blocking capture.
- Time Travel cannot clone or fork, and a restore is destructive and in place.
- Sessions and bookmarks give sequential consistency up to a bookmark, not a frozen snapshot.
- A single read batch is bounded by the 30 s API batch limit and the 50 MB query-result limit, so one statement cannot hold the catalog.

Option C is rejected. No production export, restore or replica change is part of this slice.

## What `indexMode: 'rebuild'` does

The default stays `captured`: a mismatch between the loaded production index and the catalog image is still a STOP. The next authorized attempt passes `rebuild` explicitly.

1. **Export** the same 15 tables, paged and read-only, including `film_search_term` and `film_search_sort`. This capture is **not** a coherent production snapshot. Tables are read one after another.
2. **Load** every exported table except the two index tables. The captured index is not written into the shadow, so it is not loaded and then rebuilt.
3. **Report** `writerIntegrity` from the captured index against `buildFilmSearchRows` (`src/domain/film-search-index.js`, the production builder), including `src_mask` and sort. A mismatch is `inconclusive`. It is not labeled writer drift. The report is counts by kind, affected Films, `src_mask` mismatches and sort coverage. No term text and no IDs.
4. **Insert** the rebuilt terms (with `src_mask`) and sorts into the shadow, through the existing paced loader.
5. **Verify** the landed image, including `src_mask`. A mismatch, a count mismatch, or a consistency failure stops the run.
6. **Traverse** all 8 classes to exhaustion. Ordered, deduplicated parity against the catalog-fact oracle is unchanged. `workBound` stays 200 and `setMax` stays 500.

A reader failure, a load refusal, a schema or identity mismatch, a fence failure or a budget stop is still a STOP. `writerIntegrity: inconclusive` does not turn any of those into a pass.

## Acceptance matrix

| Check | Pass | Fail closed |
| --- | --- | --- |
| Rebuilt image | `indexImage.ok` and `src_mask` matches the builder | `index_image_terms`, `index_image_src_mask`, `rebuild_count` |
| Reader | all 8 classes `parity.ok`, pages exhausted, work and provider deltas present | any reader STOP (`readerReason` retained) |
| Caps | `workBound` 200, `setMax` 500, pace 300/10000/2500, other `R2_CAPS` unchanged | cap STOP |
| Writer finding | separate `writerIntegrity`; `inconclusive` is not a reader failure and not drift | — |
| Snapshot wording | `capture` is `not_a_production_snapshot` | a report that calls the export a snapshot |

Offline regressions: a stale captured gram completes traversal with `writerIntegrity.inconclusive`; an injected reader failure during rebuild-mode traversal still stops with `film_search_unavailable`.

## Follow-up when the captured index differs

Not part of the run, and not a full parity walk.

- `followUp: 'eligible'` when the affected Films are at most `INDEX_FOLLOW_UP_MAX` (50). A separate GO may re-read only those Films' catalog facts and index rows. IDs stay in the operator's private memory.
- The operator then calls `classifyIndexFollowUp`. A second difference is `writer_drift` for that bounded set. A clean second read is `torn_capture`.
- Above 50 Films the status stays `inconclusive` (`over_cap`). No default full walk.

A bounded re-read is still not a catalog snapshot.

## Cost

Against the fourth attempt (about 258k term rows loaded, then a STOP):

- The export of the index tables stays. It is a read.
- The load of those tables is skipped.
- The rebuilt image is written once, with the same 300 ms pace.
- One keyset re-read verifies the landed rows.
- Wall budget, request timeout and the other caps stay as in the fourth-attempt envelope (`msWallTotal` 5,400,000 ms only when the GO repeats Option B).

## Operator delta

```js
const budget = createBudget({ ...R2_CAPS, msWallTotal: 5400000 }); // only if the GO repeats Option B
await runShadowLifecycle({ ...approvedArgs, budget, indexMode: 'rebuild' });
```

On any error, `extractStopEvidence(budget)` now also carries `writerIntegrity`. Record it before the guarded drop.

## Pins (this branch; re-verify on `main` after merge)

| Pin | Blob |
| --- | --- |
| harness | `aa232d52c66773f7becda34d195d085f4f1045a1` |
| harness tests | `b844e6ee2697e5de21c20b9ed3c02563e819264b` |
| reader | `963e8aa440c602305bd2cd23fc349cffa39d25f1` (unchanged) |
| index builder `src/domain/film-search-index.js` | `4e4184a14a7f90d3cc7106b7f9b6ddb1df9bceea` (unchanged) |
| canonical read model | `8241fcd11ab1ebbba4a2f24abaf854d9bfc37033` (unchanged) |
| W2 adapter | `60686dbed6b7af643d965197c7fb82cc195ba675` (unchanged) |
| runbook | `c0376eb72cf2a409248dc742f8f1c0b7de6bea4e` |
| `CLASSES_DIGEST` | `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b` (unchanged) |

Schema pin stays 74. The live schema, the production name and UUID, and a free shadow name are re-checked at the authorized preflight.
