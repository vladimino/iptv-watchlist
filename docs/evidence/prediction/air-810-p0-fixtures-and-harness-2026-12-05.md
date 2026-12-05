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

141 cases, identified `area:name`: identity 10, ledger 5, comparator 23, selection 53, input 21, cutover 9, held 8, late 3, concurrency 6, meta 3 (the case id prefix is the area; the first column of the table below counts a few areas together).

| Area | Content |
| --- | --- |
| Identity and lineage | Outbreak-type `tmdb_6950` / `21io` and the inverse alias, unproven and conflicting identity, three holders with equal outcome, retired Film with and without survivor, TV key, version and generation inventory, fingerprint generation ledger |
| Comparator C3/C3a | 25 hand-stated scenarios plus a permutation-invariance property: dominance within a comparability class, maxima M, `operational_tie`, `unresolvable`, sparse against rich, zero denominator, legacy, provenance binding |
| Selection | P2/Q1/F1/R2/M2/U1 composition (16 scenarios), 21 eligibility cases, 8 watched-state cases, the U1 ranking, outage, rejected-prefix, new Hot after a run, a production-shaped catalog (13,629 Films from the census shape, seed 810) |
| Canonical input B1 | material, display-only and priority field classification, 13 edit cases, 5 legacy-baseline cases (`observed_unproven_interval`, never `generated_with`) |
| Held, late, concurrency, cutover | Declarative target scenarios: stage drain with digest-fenced drop, late submit, manifest transfer, two runners, epoch change, fenced catch-up, cutover order |

## How the cases are judged

`runCases(adapter)` reports `pass`, `fail` or `not_delivered` per case. The bundled **oracle adapter** implements the ADR rules independently of the Worker; its passing proves the fixtures are internally consistent and match the hand-stated expectations, and nothing else. A capability that a later node has not delivered is reported `not_delivered` (28 of 141 today); it is never stubbed as passing. A null adapter yields only `not_delivered`, and 16 deliberately broken oracles (mutants) are each caught by at least one case.

Result at capture: 113 pass, 28 not_delivered, 0 fail. Fixture digest `7fbcfac265d31be4aac28852dfe670fa21642e2dea5824ae233f7f6ea1600fd3`; the self-test re-computes it in a second process.

## Existing contract of main, pinned (`prediction-p0-existing-facts.mjs`)

- `decidePredictionWorkKey` resolves the Outbreak spellings to the sole holder in both directions; two holders defer (`multi_holder`). The target of P4 replaces the deferral.
- Confidence assessor vectors: sparse 1 of 13, rich 10 of 11, all `not_applicable` has no denominator, a fingerprint without evidence is `legacy`.
- `recoveryBatchSlots(N)` equals the ADR formula for N = 0 to 300.
- The Hot lane order of the real `queue/reconcile` equals the oracle comparator on a six-Film world (expiry for rank 0 only, then availability, earliest start, id).
- Held-drain baseline (AIR-748, a measurement, **not** a claim that the old runner is repaired): inside the `stage_drain` window the stored queue is read once and the published programme zero times for an unchanged generation, identical for 2 and 5 held rows.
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
