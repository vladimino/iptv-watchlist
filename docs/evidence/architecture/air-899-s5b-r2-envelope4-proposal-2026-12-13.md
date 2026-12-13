# AIR-899 S5b-R R2 fourth attempt: schema-74 envelope and wall budget (wall budget decided; run awaiting owner GO)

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

These are full blob SHAs on this branch, and the GO re-verifies each one on `main` at preflight. Pins that have not changed since the third attempt are inherited and re-verified. This proposal file itself is pinned by the GO after merge.

| Pin | Blob / digest | Since the third attempt |
| --- | --- | --- |
| R2 GO envelope | `04091c138a595063b45cacb37578563645a97830` | inherited |
| paced-load delta | `d84dd952c6a58951290d8a608f8d971108d586ca` | inherited |
| `scripts/film-search-r2-harness.mjs` | `4fd5ca0c06f65596bb539b3a6a04162c670a4192` | new: #1505 observability and pin 74 |
| `tests/film-search-r2-harness.mjs` | `3e98e03d1e5f3aa8d3f1829df9bce9a3891b5393` | new |
| W2 adapter `scripts/film-search-w2-adapter.mjs` | `60686dbed6b7af643d965197c7fb82cc195ba675` | inherited |
| reader `src/film-search-reader.js` | `963e8aa440c602305bd2cd23fc349cffa39d25f1` | inherited |
| canonical read model `src/canonical-read-model.js` | `8241fcd11ab1ebbba4a2f24abaf854d9bfc37033` | inherited |
| `migrations/0074_event_generation_staging.sql` | `5741aa2f5546959bebc7e10904e394879cc111a4` | new |
| migration chain 0001–0074 (sha256 of the `name blob` lines in order) | `5cc8c87ea24c53815b756310ce86b477f2f4200c60bacb88f2d5eb01c22abf40` | new |
| `CLASSES_DIGEST` | `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b` | inherited (recomputed) |
| `R2_LOAD_PACE` | 300 ms / 10,000 ms / 2,500 ms | inherited |

The live schema 74 observation above was made by the executor. The authorized preflight re-checks the schema version, the production name and UUID, and that the shadow name is free.

## Wall budget

### Before traversal (third attempt)

About 1,463.4 s elapsed before the first traversal request (1,583.4 s at STOP minus the 120 s failed request). The split below depends on where the aggregate counters drew their boundaries:

| Part | Seconds |
| --- | --- |
| Production adapter, client elapsed (includes the preflight read) | 93.2 |
| Load gap waits (300 ms pace) | 553.4 |
| Shadow lifecycle request elapsed, excluding the 120 s failed traversal request (533.6 − 120) | ~413.6 |
| Residual, not measured or attributed | ~403.2 |

Schema 74 adds only empty objects, so this part is not expected to change materially.

### Traversal (assumptions, not measurements)

- **Pages.** The R1 candidate counts are proxies, not real result or page counts: browse 15,330; dense gram 2,204; token prefix 2,137; watchlist 381; the selective classes are small. `alphabetical_text` reuses the `prefix_name` query, which is small. At `limit` 25 that gives several hundred pages. The table below assumes 900 and 1,200 pages to allow for empty `workBound` continuations.
- **Requests per page.** About 26, from the offline proof (11 pages; 28–32 requests for a one-page class).
- **Seconds per request.** Two cases: 0.055 s (the run-3 title reads) and 0.118 s (the run-3 lifecycle mean, which includes load).

| Pages | s/request | Traversal | Total with ~1,463 s before |
| --- | --- | --- | --- |
| 900 | 0.055 | ~1,287 s | ~2,750 s |
| 1,200 | 0.055 | ~1,716 s | ~3,179 s |
| 900 | 0.118 | ~2,761 s | ~4,224 s |
| 1,200 | 0.118 | ~3,682 s | ~5,145 s |

These totals have no timeout margin. A 120 s in-flight failure still stops the run immediately: a larger wall allowance is not permission to retry.

### Owner decision

**Option B accepted:** `msWallTotal` 5,400,000 ms, a 90-minute lifecycle wall budget ([AIR-899 decision](https://trello.com/c/dBmAI1Jw#comment-6b1ef01da712e814632fa8a5), 13 Dec 2026). The default `R2_CAPS` stay unchanged, and the operator passes the override explicitly. This approves the budget parameter only. Executing the fourth attempt still needs final delivery, verified pins and preflight, and a separate scoped owner GO.

### Options considered

- **Recommended: `msWallTotal` 5,400,000 ms (5,400 s).** Three attempts have been used and no full-catalog traversal has been measured. 5,400 s covers the slower case above with a small margin. It does not guarantee success.
- **Tighter option: 3,600,000 ms (3,600 s).** It fits only the 0.055 s cases.
- Unchanged:
  - the 300 ms pace and the 120 s per-request timeout;
  - all row, page and load caps;
  - sticky STOP;
  - one attempt, no retry.

## Executable delta (operator)

`R2_CAPS.msWallTotal` stays at 1,800,000 ms, and the `run` instructions call `runShadowLifecycle` without a budget. Followed as written, that run would silently use 30 minutes. The only change for the fourth attempt is the operator's lifecycle invocation:

```js
const budget = createBudget({ ...R2_CAPS, msWallTotal: OWNER_SELECTED_MS }); // OWNER_SELECTED_MS = 5400000 (Option B)
log({ effectiveCaps: budget.caps });          // record the effective caps before the first request
assert(budget.caps.msWallTotal === OWNER_SELECTED_MS);
try {
  result = await runShadowLifecycle({ ...approvedArgs, budget }); // one shared budget for the whole lifecycle
} catch (error) {
  stopEvidence = extractStopEvidence(budget); // record it before the guarded cleanup
  throw error;
} finally {
  // guarded drop and describe-gone check run on success and on STOP
}
```

Notes on the delta:

- **Budget scope.** The wall budget starts when `createBudget` is called, immediately before `runShadowLifecycle`. It covers the export, load, post-load checks, title resolution and traversal. Preflight, shadow create, schema 0001–0074 and cleanup sit outside it, as in the third attempt.
- **Per-request timeout.** The W2 adapter's 120 s timeout applies to each request independently of the wall budget.
- **Unchanged.** No default changes in code, and no new mechanism or retry.

## Unchanged

- Shadow name `iptv-s5b-r2-shadow`: a fresh shadow, a guarded drop and a describe-gone check.
- The 15-table export is unchanged. Production access stays read-only export, with `rows_written=0` on every response.
- No production write, R1 replay, activation, production schema change, flag, Task, Access change, or sync/model/TMDB/discovery operation.
- STOP on any mismatch, or if the shadow name is taken.
- Raw messages, SQL, titles and IDs stay private.
