# AIR-923: D1-native Predictions P8, bounded legacy-holder inventory loader (gap G3), offline (10 Dec 2026)

Captured 10 Dec 2026 (UTC). Level L0: local files, a migrated sqlite D1 stand-in over the real legacy schema (migration 0007 tables, 0024 recovery, the full chain for the other fixtures) and an in-memory object map. **No production read or write**, no D1 or R2 access, no corpus read, no schema number or apply, no journal ENABLE, no snapshot, no backfill, no model, TMDB, sync or discovery call, no flag, Task, Access change, retry or lease reset. The loader is dormant: nothing in the Worker, runner, route, script or tool imports it. This is offline evidence of the loader contract, **not** a real-corpus result and not acceptance of P8 (P8 completes only with [AIR-926](https://trello.com/c/5osYjpA7)).

Module: [`src/prediction-legacy-holder-loader.js`](../../../src/prediction-legacy-holder-loader.js). Test: `tests/prediction-legacy-holder-loader.mjs`. Contract: [prediction-shadow-backfill reference, G3 section](../../reference/data/prediction-shadow-backfill.md#the-legacy-holder-loader-g3-air-923). Downstream: [AIR-925](https://trello.com/c/M5K93AaX) integration, [AIR-926](https://trello.com/c/5osYjpA7) production operation.

## What was shown (rework after the independent review of the first head)

The first head (47543973) was held by the Controller review. This revision changes the loader, the P4 identity rule and the tests; the obligations are in the [reference](../../reference/data/prediction-shadow-backfill.md#the-legacy-holder-loader-g3-air-923) and each is asserted by `tests/prediction-legacy-holder-loader.mjs` on the real legacy schema with legacy-writer-shaped rows and objects, the real P4 comparator and assessor, and the real ADR 0035 rule.

| Review item | Result |
| --- | --- |
| P1.1 pin, coverage, checkpoint | The pin (identity incl. recovery revision, mapping digest) is mandatory; an opening mismatch reads nothing; the closing observation classifies `source_moved` (journal coverage `unproven_by_loader`), `count_drift`, `mapping_moved`, `closing_read_failed`, and `baselineCountsOf` returns `loader_coverage_unproven` without counts. The checkpoint binds cursor, output limits, pin, counts and both digest chains and is acknowledged at the handoff boundary; a failure at every position of a page and chained holdpoints resume to the exact P4 counts, manifest and loader digest of an unbroken pass. Alias provider failure, incomplete reverse mapping and alias conflict fence the key; no Film or holder is lost or repeated across pages. |
| P1.2 occurrence provenance | Only the pointer binds to the observed current occurrence (hash, schema and prompt proven, no default prompt); `first_immutable_record` is evidence and binds nothing; `journal_proven` is verified for kind, owner, hash, schema, prompt, stamp, source and body; the real record contract is validated; each reference is validated before the merge and keeps its own key, digest and row facts; a failing current fingerprint stays typed even with no prediction; fixtures use the writer shapes (`features_json`, `display_json`, generation records); the compatibility provider is the real rule with pinned inputs, with a positive and a negative verdict. |
| P1.3 identity scheme | `generation.identity` binds exactly one formula (`legacy_full_body` = repository `fingerprintIdentityOf`, evidence included; `separated_evidence` = previous contract); no fallback; evidence-only mutation, contradictory claims and an unknown scheme are rejected; comparator parity asserted in both test files. |
| P1.4 bounded work and control | Key statements per table on the primary key (query plans asserted, no suffix union), key statements return at most a page for a 400-row lineage; bounded reader contract, UTF-8 byte accounting incl. over-limit and multibyte reads, per-Film and per-pass budgets (pass budget is a resumable holdpoint), per-Film cache, SQL byte accounting; queue aggregate before any chunk (contiguity, generation, pinned queue generation, bytes), one decode, exact retry facts, recovery revision pinned before and after a budgeted traversal, `canonical_film_id` conflicts typed, aux stage named `notInventoried` and assigned to G4/P11. |

## Measured consequence

With the review's strict provenance rule, a Film that has a lineage version without journal-proven occurrence is `unavailable` (P4 `missing_comparability_fact`). That is the honest result for overwritten legacy history; its share is unknown until the real read of AIR-926.

## Delivery evidence

- Tested tree: the working tree of the commit that carries this file (docs-only differences from the tested tree are covered by the pre-push record).
- Command: `npm run test:all` (core suite, then non-functional suite). First run: core 842 of 842 passed except one file that named a repository file in a comment (`film-prediction-repository.mjs` asserts no runtime file names it); fixed, the file passes. Second run on the corrected tree: **core suite `842 of 842 files run`, exit 0 (wall 779.6 s)**; non-functional suite exit 1: `canonical-producer-driver-mutation.mjs` and `canonical-producer-driver-mutation-b.mjs` **timed out at 300000 ms** under `jobs 6`, 5 files not started after the first failure.
- Timeout diagnosis (same as AIR-918): both files are CPU-bound mutation suites; run alone on the same tree they pass in 92 s (`part 1 of 2: ok, 58 of 115 mutants killed`) and 83 s (`part 2 of 2: ok, 57 of 115`), exit 0. The failure is the per-file limit under parallel load, not a defect; the pre-push hook runs the measurement files isolated and records the pass.
- Targeted: `node tests/prediction-legacy-holder-loader.mjs`, `film-prediction-reconciler.mjs`, `prediction-shadow-backfill.mjs`, `film-prediction-repository.mjs` ok; `npm run build` ok.

## Limits of this evidence

- No real corpus was read: real body sizes, key cardinalities, spelling counts and the share of unavailable Films are unknown until AIR-926.
- Provisional default limits only; no wall-clock or ceiling is claimed.
- The identity resolver, `spellingsOf`, the mapping digest and the composition of the real compatibility provider into a run are G4/AIR-925.
- Auxiliary-stage holds are not inventoried (`notInventoried`); their drain/preserve coverage belongs to G4/P11.
