# AIR-948 CI-3: Person V1 re-disposition (retain all five, no move)

18 Dec 2026. Offline, evidence only. Built on `1e97801`. No test, runtime, classification, weight, runner, workflow or shard change. This answers the bounded reclassification handoff ([comment 6b22cef2](https://trello.com/c/LsBwpwC5#comment-6b22cef2d0ef8ae3a2412fee)) for Person V1 after the v58 retirement (#1685). Method: each file run alone (direct), then a copy with a timestamp before each top-level `// ----` section (temporary, deleted, never committed).

## Direct cost per file and per section

| File | Direct | Setup (`reconciledWorld` + real O2 seed/run, a nine-person world) | Where the rest goes |
| --- | --- | --- | --- |
| `canonical-person-v1-retention.mjs` | 60.4 s | 1.0 s | about 59 s in one block of 13 distinct cases: argument validation, producer boundary, PASS seal, NON-PASS/STOP leaving no artifact, report-persist and publish failures, tamper/missing/mismatch refusals, O3-style working copy, terminal binding, private-output path refusals |
| `canonical-person-v1-parity.mjs` | 51.0 s | 1.1 s | passing run 1.8 s; monotonicity 2.7 s; typed legacy key gap 3.1 s; baseline plus causal delta 5.3 s then deterministic injection helpers 16.1 s (five Film-table "followed" variants, admission, race, async effect and failure); no-prefill world 6.3 s; grounding, no-witness, regression, overload retry 1.5 s each; multi-page holder 0.06 s; grounding completeness 1.4 s; multi-page aliases and capped holder 1.7 s; main entry 3.0 s; STOP evidence 2.6 s |
| `canonical-person-v1-proof.mjs` | 37.1 s | 1.1 s | one section: the reusable Film proof and movement re-judgement |
| `canonical-person-v1-reconcile.mjs` | 31.2 s | 1.0 s | real writers moving data during capture 9.9 s; genuine failures that still stop 12.4 s; completeness cases against an independent live projection 7.8 s |
| `canonical-person-v1-diagnostics.mjs` | 18.4 s | 1.1 s | grounding diagnostics 1.5 s; scoped filmography diagnostic (11-chain, 250-film cases) 15.8 s |

Total about 198 s direct; the CI file times were 326.9 s for the five files (run 49852618322).

## Disposition per scenario group

| Scenario group | Core witness | Nightly original | Why no coverage loss would hold / why not moved | Cost |
| --- | --- | --- | --- | --- |
| Setup (reconciled nine-person world) | each file | none | 1.0 to 1.1 s per file, five separate processes; sharing it would need a new fixture framework, not requested | 5.3 s total |
| Multi-page holder (250 films), multi-page aliases (450) and capped holder | `parity` | none | the only scale-shaped cases; they are the pagination and cursor contract and cost 0.06 s and 1.7 s | 1.8 s |
| 11-chain and 250-film diagnostic | `diagnostics` | none | bounded-before-read contract of the scoped diagnostic, not a repeated cohort | inside 15.8 s |
| Film-table "followed" variants (identity, trust, redirect, credit, credit record, admission, race) | `parity` | none | each names a different table that must be refreshed by the fence; they are distinct tests of one mechanism, not repeats. Keeping one and moving the others would leave per-table refresh unwitnessed in core | about 10 s |
| Retention, tamper, mismatch, binding, path refusals | `retention` | none | every case is a distinct refusal or seal contract of the PASS-only artifact; no repeated cohort or load figure | 59 s |
| Proof, reconcile stops and completeness | `proof`, `reconcile` | none | the Film proof, the genuine stops and the independent-projection equality are the contract | 37 s, 31 s |

## Result

No scenario in the five Person V1 files is a scale, repeat, mutation, wall-clock or heap measurement that can be separated without losing a distinct contract; the one scale-shaped group (pagination) costs 1.8 s. By the handoff rule (retain where unique; no blanket moves, no path-based skips, no new framework) all five stay in core unchanged. The `historical-inferred-claim*` group (9 files, 91 s in the context run) and H930 were not examined further: the handoff allows them only when a concrete bounded case is shown, and none is. The retention notes already in `scripts/test-classification.mjs` stay accurate.

Expected effect on the 180 s target: none. It stays unmet and non-blocking, and the shard count or workflow can change only by owner decision.
