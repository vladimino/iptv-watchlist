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

## Second review round (residuals P1.1a to P1.4a on head 5e2cff3)

| Residual | Result (all asserted in `tests/prediction-legacy-holder-loader.mjs`) |
| --- | --- |
| P1.1a one comparison context | The compatibility provider pin is part of the source pin and checkpoint; a provider without the pinned `pin`, a changed registry/target/profile/mode, or a resume under another provider is refused (`comparison_pin_mismatch`, `checkpoint_pin_mismatch`); `dryRun` refuses a different loader resolver (`resolver_mismatch`). An incomplete inverse or a failing lookup sets `attributionIssues` and the closing coverage `attribution_incomplete`, so the baseline is refused. The checkpoint digest is stated as a trusted-consumer integrity check. |
| P1.2a occurrence binding | The current row binds only when its stamp is valid and not younger than the prediction (the review's counterexample, prediction 2026-09-01 against fingerprint 2026-11-01, is now unbound and the dry run adopts 0). The journal hook is version- and reference-specific, consulted before the current row, verified for the full evidence shape and typed source commit. Occurrence identity includes the stamp. A reference problem of any reference travels with the version and P4 keeps it `source_unproven`: the valid-pointer-plus-contradicting-repeat fixture is not chosen by the actual P4 (`adopted=0`). A failing current fingerprint is a holder `sourceProblems` fact, not a fabricated version. Generations carry `importable`, `importBlock`, `promptSource`, `producedFields`, `legacyRecord`; a mirror of the G1 shape checks (PR 1446 head b20e597) passes for every importable one. |
| P1.3a evidence provenance | P4 asserts the assessed quality vector in both schemes: evidence-only mutation, an injected map without inline evidence, an unverified separate map (all refused) and a legitimate map with its verified digest (same vector). The no-scheme default is unchanged. |
| P1.4a control coherence and bounds | Mandatory identity; exact queue read with per-chunk sequence, generation and bytes and a closing aggregate and authority read (a swap between the reads is `queue_moved`); a plain `[]` or `null` queue is `queue_unreadable`; full retry facts in the descriptor; full intents (tmdb, lid, tokens) and cohort rows; `inventoryComplete` versus `mappingResolved`; control byte bound. Lineage distinct keys by index seek: 185 SQLite VM steps for 100 and for 5 000 duplicate rows, against a growing count for the former `GROUP BY`. Pin `count(*)` scans accounted separately; page SQL byte allowance enforced and its peak reported, with no peak-memory claim. |

## Third review round (P1.1b, P1.2b, P1.4b on head 4a4cadc1)

| Item | Result (asserted in `tests/prediction-legacy-holder-loader.mjs`) |
| --- | --- |
| P1.1b comparison pin | Options contract, evaluator version and metadata revision are required and in the pin; each variant fails a resume with `checkpoint_pin_mismatch`; metadata movement during a pass is `comparison_moved`. |
| P1.2b binding | Restored current occurrence: evidence kept, version non-executable, dry run adopts 0. Contradictory or throwing journal: no fall-through (`journal_evidence_invalid` / `_unavailable`). Repeated eventId with different facts is invalid. `importGenerationProblem` is differentially tested from a real importable generation. |
| P1.4b control state | `pin` mandatory; mapping digest checked at both ends; queue bytes bounded before and after materialisation; typed `deferred`, `mappingResolved` separate from `inventoryComplete`; intents of one Film in several cohorts mapped separately. |

## Fourth review round (P1.1c, P1.4c on head 9b77b4a5)

| Item | Result (asserted in `tests/prediction-legacy-holder-loader.mjs`) |
| --- | --- |
| P1.1c comparison data | The evaluator receives a frozen snapshot of the options; replacing the caller's vocabulary or digest after construction changes neither verdict nor pin. The assessor contract is pinned (`assessorContract`), `dryRun` refuses a missing or different `assess.contract` (`assessor_contract_mismatch`). |
| P1.4c closing observation | A late mapping move or a closing read past the byte allowance (the final revision read included) withdraws `mapped`, sets `mappingResolved` and `complete` false and records `withdrawn`; raw facts are kept; an unmoved read still certifies. |
| Shared contract | `importGenerationProblem` is documented as a shape mirror, not G1 admission proof; the real writer fixture is AIR-922. |

## Delivery evidence (corrected head)

- Tested tree: the working tree of the commit that carries this file (docs-only differences from the tested tree are covered by the pre-push record).
- Command: `TEST_JOBS=3 npm run test:all` (lower parallelism, because two mutation files exceed the 300 s per-file limit at the default `jobs 6`). Result: core suite **842 of 842 files run, wall 1000.5 s**; non-functional suite **38 of 38 files run, wall 356.7 s**; exit 0. This replaces the earlier partial run (non-functional exit 1, two timeouts, five files not started); nothing is claimed from isolated runs.
- Targeted: `node tests/prediction-legacy-holder-loader.mjs`, `film-prediction-reconciler.mjs`, `prediction-shadow-backfill.mjs`, `film-prediction-repository.mjs` ok; `npm run build` ok.

## Limits of this evidence

- No real corpus was read: real body sizes, key cardinalities, spelling counts and the share of unavailable Films are unknown until AIR-926.
- Provisional default limits only; no wall-clock or ceiling is claimed.
- The identity resolver, `spellingsOf`, the mapping digest and the composition of the real compatibility provider into a run are G4/AIR-925.
- Auxiliary-stage holds are not inventoried (`notInventoried`); their drain/preserve coverage belongs to G4/P11.
