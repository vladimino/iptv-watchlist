# AIR-899 S5b-R R2 fourth attempt: index-image STOP, offline RCA

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Run evidence: [fourth attempt](air-899-s5b-r2d-measurement-2026-12-13.md).
- Date: 13 Dec 2026. Offline only: no production read, shadow or other provider call was made for this RCA.
- Outcome: **INCONCLUSIVE on the historical cause.** The inputs needed to tell the candidate causes apart were not retained. This change adds the missing observability and sets out the options for reaching traversal. No fifth attempt, production repair or parity-gate relaxation follows from it.

## What the STOP means

- `indexImageConsistency` compares two **sets** of `(kind, term, film_id, name_id)`: the image rebuilt from the exported catalog facts, and the loaded `film_search_term` rows. It throws before the sort comparison and before traversal.
- The run reported expected 258,215 and actual 258,228. **+13 is the net difference in cardinality.** It is neither the size of the symmetric difference nor a count of 13 stale rows: the actual-only and expected-only sets could each be larger.
- Two loads completing in a row is an observation, not a stability guarantee.

## Retained inputs

| Input | Retained? |
| --- | --- |
| Raw export rows (catalog tables, `film_search_term`, `film_search_sort`) for attempt 4 | **No.** They existed only transiently in the operator process memory during the run. The private directory kept only aggregates, the log and sanitized error details. |
| Loaded shadow rows | **No.** The shadow was dropped per the GO. |
| Per-request adapter records | **No.** Only adapter totals. |
| Attempt-3 raw rows | **No.** Aggregates only. The same check passed then (15,403 Films). |

Because these inputs are missing, the following cannot be computed for the historical run:
- the actual-only and expected-only sets by kind;
- the affected Film counts;
- `src_mask` and sort separately;
- export-versus-loaded rows and keyset completeness.

**Correction to the attempt-4 evidence ([#1520](https://github.com/vladimino/iptv-watchlist/pull/1520)).** Its safety line says raw responses, SQL, titles and IDs "stayed in a private local directory". That was imprecise. The raw data stayed private: it was never published, and it lived only in the operator's process memory. The private directory retained only aggregates, the log and sanitized errors, so nothing raw is available afterwards. The same holds for attempt 3.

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

## Options for reaching traversal (decision brief; nothing authorized)

### A. Live index-parity walk (`film_search_backfill {mode:'parity'}`): not recommended by default

- **Cost is not bounded end to end.**
  - Each invocation defaults to a 20,000 ms budget and 1,000 D1 executions.
  - AIR-877 production evidence records 581 initial parity pages, and final calls of 20.4–22.1 s with 162–192 D1 queries per Film page.
  - A full walk could take hours, not just a few invocations.
- **Acceptance is not a single flag.**
  - Resumed pages have `fromStart: false`, so `zeroDifferences` can never become true on a resumed call.
  - Acceptance needs continuous aggregate coverage across calls, a clean range in every dimension, all three cursors exhausted and stable pins across calls.
  - It also needs explicit total-cost, stop and no-progress rules.
- **Its answer is weaker than it looks.**
  - The pins are authority markers, not a catalog snapshot. Zero drift observed over a walk does not exclude drift somewhere else meanwhile, and it says nothing about the historical capture.
  - The raw response includes bounded Film ID lists and cursors, so only the published evidence would be sanitized.

### B. Bracketed export: not a coherent snapshot

The idea: before and after the export, hash per-table row counts plus an aggregate digest over the key and content columns of the catalog and index tables, and fail closed as `capture_inconsistent` on any change. Its limits:

- **Matching brackets prove little.** They do not show that the exported rows equal any single image. The captured content would have to be checked against the witness, which costs a second full read.
- **It misses some writes.** A write that is undone between the two scans (ABA) can pass.
- **It may block runs.** With normal production writes going on, it can reject attempt after attempt.
- **Its cost** is at least two extra full scans of the bracketed tables.
- It is a detector, not a snapshot.

### C. A consistent capture supported by the provider

The D1 export (SQL dump) API may give a single-point capture. This is **not verified here**. The documented behaviour and its impact on production requests during the dump must be checked first.

### D. Smallest path to an informative traversal (recommended for owner decision)

- **Make the reader proof and writer drift two separate findings.**
  - Run traversal over a dataset that is coherent by construction: the captured catalog, plus an index rebuilt from that same capture with the production `buildFilmSearchRows` before traversal.
  - Keep the real ordered-parity gate against the catalog-fact oracle unchanged.
  - Report the production index-versus-catalog comparison separately as writer-drift evidence, using the sanitized difference added here. Treat it as a finding, not as a reason to skip the reader proof.
- **It needs no permanent snapshot infrastructure and does not relax the reader gate.**
- **What changes is material.** The fourth-attempt `index_image_terms` STOP would no longer block traversal; it would be reported. That is a material change to the R2 contract and needs explicit owner direction before any design or run.

Without D, the next full run is likely to be uninformative again whenever production writes land during the export.

