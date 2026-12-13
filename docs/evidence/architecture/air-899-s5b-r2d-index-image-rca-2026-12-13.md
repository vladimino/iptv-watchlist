# AIR-899 S5b-R R2 fourth attempt: index-image STOP, offline RCA

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Run evidence: [fourth attempt](air-899-s5b-r2d-measurement-2026-12-13.md).
- Date: 13 Dec 2026. Offline only: no production read, shadow or other provider call was made for this RCA.
- Outcome: **INCONCLUSIVE on the historical cause.** The inputs needed to tell the candidate causes apart were not retained. This change adds the missing observability, and a bounded read-only check is proposed. No fifth attempt, production repair or parity-gate relaxation follows from it.

## What the STOP means

- `indexImageConsistency` compares two **sets** of `(kind, term, film_id, name_id)`: the image rebuilt from the exported catalog facts, and the loaded `film_search_term` rows. It throws before the sort comparison and before traversal.
- The run reported expected 258,215 and actual 258,228. **+13 is the net difference in cardinality.** It is neither the size of the symmetric difference nor a count of 13 stale rows: the actual-only and expected-only sets could each be larger.
- Two loads completing in a row is an observation, not a stability guarantee.

## Retained inputs

| Input | Retained? |
| --- | --- |
| Raw export rows (catalog tables, `film_search_term`, `film_search_sort`) for attempt 4 | **No.** The private operator kept only aggregates, the log and sanitized error details. |
| Loaded shadow rows | **No.** The shadow was dropped per the GO. |
| Per-request adapter records | **No.** Only adapter totals. |
| Attempt-3 raw rows | **No.** Aggregates only. The same check passed then (15,403 Films). |

Because these inputs are missing, the following cannot be computed for the historical run:
- the actual-only and expected-only sets by kind;
- the affected Film counts;
- `src_mask` and sort separately;
- export-versus-loaded rows and keyset completeness.

## Code-level checks (offline)

- **Reconstruction uses the production builder.** The harness rebuilds terms with `buildFilmSearchRows` from `src/domain/film-search-index.js`. The production index writer (`src/film-search-index-writer.js` through `src/film-search-index-unit.js`) uses the same builder.
- **Title input is consistent in principle.**
  - The harness uses `ReadModel.displayTitles`; the writer uses `displayTitleOf`. Both resolve owner evidence first, with no lower tier chosen on `owner_conflict`, then `resolveLocalization`. Both yield `null` on an owner conflict, as `catalogFromRows` maps `value ?? null`.
  - Original title and aliases come from the same exported `film` and `film_alias` rows.
  - No reconstruction defect was found by reading the code. This does not rule out a subtle difference in the resolver inputs.
- **Index drift is anticipated by design.** A dedicated reconciler (`src/film-localization-reconciler.js`, AIR-663) and the read-only parity operator (`film_search_backfill` mode `parity`, `diagnoseFilmSearchParity`) exist because index rows can lag the authoritative facts.
- **The export is not one snapshot.** Fifteen tables are read in sequence over about 91 s. A production write between the catalog tables and `film_search_term` can create a mismatch in either direction.

The candidate causes remain open:
- capture inconsistency;
- real writer or index drift;
- a reconstruction error.

## Observability added in this change

- The lifecycle sets phase `index_image` before the comparison.
- On a term mismatch, the error details now carry `termSetDifference`:
  - for the expected-only side and the actual-only side: row counts by kind, affected Films, and Films absent from the exported catalog;
  - Films on both sides.
  It holds no term text and no IDs.
- `extractStopEvidence(budget).indexImage` carries these details. The runbook now requires the operator to record `extractStopEvidence` on **any** error. The attempt-4 operator recorded it only when `budget.stop` was set, and the index-image check does not set it.
- Test: an injected stale gram row gives phase `index_image`, `actualOnly {gram: 1}`, one Film and no raw values.

## Proposed next steps (each needs separate authorization)

1. **Bounded read-only live check: exact proposal, not run.**
   - **Call.** IPTV MCP `film_search_backfill` with `{mode: 'parity'}`, then repeated with the returned `after`, `sortAfter` and `termAfter` cursors until every dimension completes. The handler rejects any other argument in this mode (`invalid_arguments_for_read_only_mode`). It answers `sideEffects: 'none'`.
   - **What it does.** `diagnoseFilmSearchParity` walks every admitted Film and runs keyset orphan scans over `film_search_term` and `film_search_sort`. It compares stored index rows with the rows rebuilt from authority by the writer's own resolver.
   - **Bounds.**
     - The hard counting meter enforces the D1 query budget per invocation: `d1Queries` never exceeds `d1QueryLimit`.
     - There is no write, no queue and no Task.
     - Pins are re-read at the end of each call, and acceptance requires identical pins across the walk.
   - **Output.** Aggregates and cursors only: stale, unavailable and orphan counts and `zeroDifferences`. No titles or IDs.
   - **Expected cost.** About 15,435 Films over several resumable invocations, each bounded by its query budget.
   - **Decision affected.**
     - If `zeroDifferences` holds with stable pins, current production index drift is excluded. Attempt 4 then most likely saw a capture inconsistency, though this is still not proof of the past.
     - If stale or orphan ranges are reported, real index drift exists and is a separate defect for the existing reconciler path (AIR-663 and AIR-877), under its own GO.
   - Running it needs the owner's separate authorization. A later live state does not prove the historical cause.
2. **Coherent capture for any future attempt.** Bracket the export: record per-table row counts and an aggregate digest of the catalog and index tables before and after the export, and treat a change as `capture_inconsistent`, distinct from `index_image_terms`. This is an offline harness change, to be proposed separately.

Until one of these is done, the attempt-4 STOP stays attributed to "capture inconsistency or index drift, unresolved".
