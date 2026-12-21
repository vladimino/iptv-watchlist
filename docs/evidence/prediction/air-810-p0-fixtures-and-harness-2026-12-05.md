# AIR-810: D1-native Predictions P0, offline fixtures and regression harness

Captured 5 Dec 2026 (UTC) on branch `claude/brave-brown-2vvc9y`. Level L0: local files, a sqlite D1 stand-in and an in-memory R2 only. No production read or write, no model, TMDB, sync or discovery call, no Task, flag or Access change. No runtime source and no schema changed.

Scope: first atomic slice of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md). It delivers reusable deterministic fixtures and a regression harness for the nodes P1 to P18; it does not start P1 and does not touch AIR-748 or PR #1222.

## What is delivered

| Part | Where |
| --- | --- |
| Fixture library (deterministic: fixed `T0` 2026-12-05T12:00Z, seeded PRNG, no clock, no random) | `tests/prediction-p0/` (entry `index.mjs`) |
| Test matrix, one entry per row of ADR section 15 (37 rows, parsed from the ADR by the self-test) | `tests/prediction-p0/matrix.mjs` |
| Harness self-test | `tests/prediction-p0-harness.mjs` |
| Pins of the current contract of `main` | `tests/prediction-p0-existing-facts.mjs` |
| Developer reference | [tests/prediction-p0/README.md](../../../tests/prediction-p0/README.md) |

## Fixture areas and cases

156 cases, counted by the generator (`P0.reportOf(await P0.runCases(P0.oracleAdapter))`, see the [README](../../../tests/prediction-p0/README.md)), grouped by case id prefix:

| Group | Cases | Pass on oracle | not_delivered |
| --- | --- | --- | --- |
| identity | 10 | 10 | 0 |
| comparator | 23 | 23 | 0 |
| ledger | 5 | 5 | 0 |
| selection (compose, eligibility, B1, watched, plans, target scenarios) | 67 | 58 | 9 |
| input (edits, baseline, baseline chained into selection) | 22 | 22 | 0 |
| cutover | 9 | 1 | 8 |
| held | 8 | 0 | 8 |
| late | 3 | 0 | 3 |
| concurrency | 6 | 0 | 6 |
| meta (retirement, history, query plans) | 3 | 0 | 3 |
| **Total** | **156** | **119** | **37** |

| Area | Content |
| --- | --- |
| Identity and lineage | Outbreak-type `tmdb_6950` / `21io` and the inverse alias, unproven and conflicting identity, three holders with equal outcome, retired Film with and without survivor, TV key, generation inventory, fingerprint generation ledger. The contract checks the owning film.id of the current pointer (the survivor, never a retired key), no pointer for a fenced identity, the chosen version, the exact original bound generation, one disposition for every inventory entry, generation and content accounting, raw references distinct from normalized hashes, non-fabricated legacy provenance including generation schema and invalidation, and zero adoption and generation for a fenced identity; the expected binding is derived from the fixture, never from an adapter |
| Comparator C3/C3a | hand-stated scenarios plus a permutation-invariance property: dominance within a comparability class, maxima M, `operational_tie`, `unresolvable`, sparse against rich, zero denominator, legacy, provenance binding |
| Selection | P2/Q1/F1/R2/M2/U1 composition, eligibility and watched-state cases, the U1 ranking, outage, rejected-prefix, new Hot after a run, a production-shaped catalog (13,629 Films, seed 810). B1 is part of the selection contract: a basis is `generated_with`, `observed_baseline` or `unknown_legacy`, durable proven staleness is a separate fact; an unknown legacy basis of a compatible prediction is not work (exact verdict null) but stays in the necessary-predicate candidate set (unknown counts as possibly needing work), proven staleness survives an equal observed baseline, and a later material edit selects without any EPG involvement. Declarative target scenarios (not delivered) state the row 14 and 30 obligations: memo invalidation on same-version fingerprint change, identity, profile, registry, feature and basis change; dry-run with zero writes; a filled manifest without a tail scan and with unclassified reporting; no missed and no duplicated ready work over calls. Query plan evidence must be named and non-empty and must separate an unbounded index scan from a bounded keyset traversal |
| Canonical input B1 | material, display-only and priority field classification, edit cases, legacy-baseline cases (`observed_unproven_interval`, never `generated_with`), and a case that chains each baseline decision into selection and a later edit using the real material digests (the observed digest the baseline returned and the adapter's digest after the edit; a wrong digest fails) |
| Held, late, concurrency, cutover | Declarative target scenarios. The held-drain scenarios carry the recorded 7-row, 38,020-byte AIR-748 stage as input; an adapter must report one result per stage keyed by the fixture digest, with the committed count and Film ids compared with the fixture items. Whole-collection decodes and whole-document reads per held Film must be zero; indexed per-Film reads, statements, bytes and working set are measured and never capped |

## How the cases are judged

`runCases(adapter)` reports `pass`, `fail` or `not_delivered` per case. Adapters may be synchronous or return Promises: every call is awaited and a rejection fails that case. Adapters receive scenario inputs without their expected outcome. The bundled **oracle adapter** implements the ADR rules independently of the Worker; its passing proves the fixtures are internally consistent and match the hand-stated expectations, and nothing else: it is not evidence of runtime conformance. A capability that a later node has not delivered is reported `not_delivered` (37 of 156 today); it is never stubbed as passing. A null adapter yields only `not_delivered`, and 29 deliberately broken oracles (mutants), among them ones that keep every inventory key and corrupt only the classification, binding, owner, pointer, generation schema, invalidation or provenance, are each caught by the intended case. An asynchronous copy of the oracle gives identical verdicts.

Result at capture: 119 pass, 37 not_delivered, 0 fail. Fixture digest `991cb957cf92d03ffbbdcd1fec20bba141a9d3d5abb707aaf77477615d053a3e`; the self-test re-computes it in a second process.

## Existing contract of main, pinned (`prediction-p0-existing-facts.mjs`)

- `decidePredictionWorkKey` is a tested but **dormant** export (no production path calls it): its stated contract resolves the Outbreak spellings to the sole holder in both directions and defers two holders (`multi_holder`). This pins the stated contract, not the behavior of the reachable runner.
- Confidence assessor vectors: sparse 1 of 13, rich 10 of 11, all `not_applicable` has no denominator, a fingerprint without evidence is `legacy`.
- `recoveryBatchSlots(N)` equals the ADR formula for N = 0 to 300.
- The Hot lane order of the real `queue/reconcile` equals the oracle comparator on a six-Film world (expiry for rank 0 only, then availability, earliest start, id).
- Held-drain baseline (AIR-748): a **historical measurement** of the old runner, not production OOM proof, not a target and not a claim that the runner is repaired: inside the `stage_drain` window the stored queue is read once and the published programme zero times for an unchanged generation, identical for 2 and 5 held rows. The reusable target scenarios do not require constant reads.
- Retirement inventory of decision 12: 11 entries, structure only; hit counts at capture were queue document 12, queue writers 10, queue tools 6, limbo reader 4, mutable mirrors 6, dormant modules 4, one each for `peReconcileQueue`, recovery overlay, programme model metadata, ratings coverage coupling and deferred start. They are recorded here, not pinned, because P12/P13 must lower them.
- Every AIR-712 evidence file is readable.

## Interpretation points

- I1 and I2 (comparator.mjs header): where ADR 0245 leaves a corner of C3/C3a open, the oracle states the reading it uses. The two readings are listed there so P4 can confirm or amend them in its own ADR-compliant change; the hand-stated expectations, not the oracle, are the authority.
- No hard resource ceiling is invented: the meter records measured counters (statements, reads, bytes) and the cases that need an upper bound compare two scales against each other.

## Limitations

- Prediction-presence and migration comparator keys are not exercised against the real queue builder: they need saved fingerprints and predictions that the offline world does not carry. The oracle covers them by hand-stated expectations only.
- Target behavior (held, late, concurrency, cutover) is declarative until P6/P11/P18 supply an adapter capability.
- Local sqlite does not reproduce the Cloudflare memory limit; counters are call counts.

Documentation impact: this page, the [evidence registry](../README.md), the [prediction evidence index](README.md) and the developer reference above. No Mermaid change.

[Registry](../README.md). No production write is authorized.
