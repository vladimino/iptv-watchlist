# AIR-899 S5b-R R2 fourth attempt: schema-74 envelope and wall budget (proposal, awaiting owner GO)

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Base: [R2 GO envelope](air-899-s5b-r2-go-envelope-2026-12-12.md), [paced-load delta](air-899-s5b-r2-paced-load-proposal-2026-12-13.md), [third attempt](air-899-s5b-r2c-measurement-2026-12-13.md) and the STOP hand-off from #1505.
- Date: 13 Dec 2026. Offline preparation only. No production or shadow call was made for the run. The live schema read below was a single read-only `SELECT`.
- This proposal authorizes nothing. A fourth attempt needs a separate owner GO that fixes the pins, the caps and the wall budget.

## What changes against the third attempt

### Schema 74

- Live read on 13 Dec 2026 against production D1 `iptv` (`3fba0e0a-…`): `schema_contract` version **74**, `rows_written=0`.
- Migration `0074_event_generation_staging.sql` adds empty Event staging objects (`event_stage`, its indexes and triggers) and re-creates the 0059 Event guards. The run does not export or load any Event table. None of the 15 exported tables changes, and the reader has no schema-version dependency.
- The harness pin moves `SCHEMA_PIN` 73 → 74. The run applies migrations 0001–0074 to the shadow and checks version 74 on both production and the shadow.
- Offline proof on the full 0001–0074 chain (`node scripts/film-search-r2-harness.mjs prove`, sqlite):
  - all 8 classes have ordered parity `ok`;
  - 11 pages;
  - no STOP.
- `node tests/film-search-r2-harness.mjs` passes at pin 74.

### Pins proposed for the GO

These are blob hashes on this branch. Re-verify them on `main` after merge.

| File | Blob |
| --- | --- |
| `scripts/film-search-r2-harness.mjs` | `4fd5ca0c…` |
| `tests/film-search-r2-harness.mjs` | `3e98e03d…` |
| `src/film-search-reader.js` | `963e8aa4…` (unchanged since the third attempt) |
| `migrations/0074_event_generation_staging.sql` | `5741aa2f…` |

## Wall budget

### Before traversal (measured in the third attempt)

About 1,463 s of the 1,800 s cap were used before the first traversal request:

| Part | Seconds |
| --- | --- |
| Production export, client elapsed | ~93 |
| Load gap waits (300 ms pace, 1,851 waits) | ~553 |
| Shadow requests for load, post-load reads and title resolution | ~534 |
| Not attributed in the retained aggregates. Most likely local statement building and validation; unproven. | ~283 |

Schema 74 adds only empty objects to the shadow, so this part should not change materially.

### Traversal (estimate)

- **Pages at the default `limit` of 25**, from the R1 candidate counts:

  | Class | Candidates | Pages |
  | --- | --- | --- |
  | browse | 15,330 | ~614 |
  | dense gram | 2,204 | ~89 |
  | token prefix | 2,137 | ~86 |
  | alphabetical with text | (similar to the gram class) | ~89 |
  | watchlist | 381 | ~16 |
  | selective classes | — | ~1 each |

  That is about 900 pages, or up to about 1,200 with empty `workBound` continuations.
- **Shadow requests per page.** The offline proof shows about 28–32 requests for a one-page class and about 26 for each further page. Each page runs 7–14 reader statements in 3–8 round trips, plus title and collaborator reads. Use 26 per page.
- **Seconds per read request.** Title resolution in the third attempt is the closest read-only analogue: 2,326 shadow requests in 127.7 s, about 0.055 s each. The lifecycle-wide mean of about 0.118 s includes the heavier load batches.
- **Estimate:**
  - about 900–1,200 pages × 26 requests × 0.055 s ≈ 1,290–1,720 s;
  - with the 0.118 s mean instead, ≈ 2,760–3,680 s, which would not fit.
- The estimate is unverified on the full catalog. The cost of the dense classes, and whether the timeout seen in the third attempt recurs, are unknown.

### Proposal

- Keep the 300 ms load pace. It had zero refusals, and traversal is not paced.
- Raise `msWallTotal` from 1,800 s to **3,600 s**. That covers about 1,463 s before traversal, up to about 1,720 s of traversal and the 120 s timeout margin.
- Keep every other cap unchanged, including the per-request 120 s timeout.
- One attempt, no retry. A STOP is recorded through `extractStopEvidence(budget)` per the [measurement runbook](../../runbooks/film-search-measurement.md).
- If the owner wants headroom for the slower case, the alternative is 5,400 s. It is not recommended without evidence.

## Unchanged

- Shadow name `iptv-s5b-r2-shadow`: a fresh shadow, a guarded drop and a describe-gone check.
- Production access stays read-only export, with `rows_written=0` on every response.
- No production write, R1 replay, activation, production schema change, flag, Task, Access change, or sync/model/TMDB/discovery operation.
- STOP on any mismatch, or if the shadow name is taken.
- Raw messages, SQL, titles and IDs stay private.
