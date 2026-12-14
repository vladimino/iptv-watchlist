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

Not part of this run, and not designed here. `affectedFilms` is the distinct set of Films with a missing key, an extra key, a `src_mask` mismatch or a sort mismatch. One Film with several of those counts once.

- At most 50 Films (`followUp: 'eligible'`): `writerIntegrityPrivate` holds, for those Films only, the captured term and sort rows, the expected rows from `buildFilmSearchRows`, and the captured catalog facts (`displayTitle`, `originalTitle`, `aliases`, or `absent: true`). It is not in `extractStopEvidence`, the published result, logs or git.
- Before cleanup the operator writes that object alone with `writePrivateWitness` to a file outside the repository, mode `0600`. The file is deleted when a follow-up GO is declined or finished, or after seven days, whichever comes first. The budget is not dumped.
- Above 50 Films nothing is kept (`over_cap`).
- `classifyIndexFollowUp` only labels a later observation. It requires `complete`, `candidateSetEqual` and `factsCompared`. Then `differencePersists: true` is `difference_persists` and `false` is `not_reproduced`. A missing flag stays `inconclusive`. Neither label names a cause, and neither says the historical capture was torn or that the writer has drifted.

## Operational inheritance

This attempt inherits the [fourth-attempt envelope](air-899-s5b-r2-envelope4-proposal-2026-12-13.md), including Option B (`msWallTotal` 5,400,000 ms) when the GO repeats it. The default cap stays 1,800,000 ms.

- Production `iptv` / `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, schema pin 74, read-only export, `rows_written=0`.
- Fresh shadow `iptv-s5b-r2-shadow`, schema 0001–0074, guarded drop and describe-gone. Chain digest from the fourth attempt: `5cc8c87ea24c53815b756310ce86b477f2f4200c60bacb88f2d5eb01c22abf40` (re-verify at preflight).
- Pace 300 / 10,000 / 2,500 ms, request timeout 120 s, sticky STOP, one attempt, no retry.
- `assertShadowWritable` runs before each rebuilt table. A wrong uuid or name writes nothing.
- Redirect rows that are still Films stop the run before the rebuild writes. Sort coverage is checked after the rebuild.
- Preflight re-checks the live schema, name, UUID and a free shadow name.

## Cost at the fourth-attempt size (~258k term rows)

- The captured index is still exported (a read) and is not inserted. The rebuilt image is inserted once, paced, about the same write volume as the fourth attempt's index load, plus one keyset readback (~260 requests at 1,000 rows).
- Local memory holds the captured rows, the rebuilt rows and the readback at the same time. At a few hundred bytes per row object that is on the order of 100–200 MB. The readback is assigned by reference (`adoptReadback`); it is not spread into a call.
- `phases.titles` is the title resolution between the catalog reads and the rebuild. `phases.indexRebuild` is the rebuild writes and the readback (`loadStatements`, `loadRowsWritten`, `msWall`), separate from traversal. Per-class reader metrics stay on `classes`.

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
| harness | `c2e2305fe13808131ea3f609b2573aacf171899c` |
| harness tests | `84a4b094b8ddd62d11941c37d7ffa6e32392e1a4` |
| reader | `963e8aa440c602305bd2cd23fc349cffa39d25f1` (unchanged) |
| index builder `src/domain/film-search-index.js` | `4e4184a14a7f90d3cc7106b7f9b6ddb1df9bceea` (unchanged) |
| canonical read model | `8241fcd11ab1ebbba4a2f24abaf854d9bfc37033` (unchanged) |
| W2 adapter | `60686dbed6b7af643d965197c7fb82cc195ba675` (unchanged) |
| runbook | `578b38a4d7a28f1e2951cac32cf4aa9922083e03` |
| `CLASSES_DIGEST` | `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b` (unchanged) |

Schema pin stays 74. The live schema, the production name and UUID, and a free shadow name are re-checked at the authorized preflight.
