# AIR-762: offline preparation of the Canonical Person O2 operator (7 Dec 2026)

Dated record of card [AIR-762](https://trello.com/c/86deliDI) preparation scope only (ADR 0236 decision 11 step 4, ADR 0242): the dormant production operator `scripts/canonical-person-o2-production.mjs`, its offline proof, and the exact plan an owner GO would approve. **No production read or write was made for this preparation: no snapshot was taken from production, no reconciliation or producer was run, and no flag, Task, marker or Access state was touched.** Live counts cited below from earlier cards are dated observations, not present state; the operation re-reads everything live in its own window. The operator is **not a GO**.

## Deliverable and pin

- `scripts/canonical-person-o2-production.mjs` (40,950 bytes at preparation): SHA-256 `02140f5f9f09e6b8a05878f28016a035f81ceb23d4e14508c0c61853f74af33b`, Git blob `a9a1c25851d34504f520768f89fcc15358cb908b`. `--status` prints the pin of the exact bytes on disk; `--seed`/`--run` refuse any other pin (`operator_sha256_mismatch`) before reading or writing.
- `src/canonical-person-shadow.js`: export-only change — `shadowRecordOf`, `admitStatements`, `legacyFactsStatements`, `mirrorStatement` and `redirectStatement` are now exported so the operator reuses the S4 definitions themselves instead of copying their SQL. No statement text changed.
- Offline proof: `tests/canonical-person-o2-production.mjs` (core suite). The production transport composition (strict exact reads, tracked writes, retries 0, target identity check, bookmarks) is the 0058 operator's proven composition, reused unchanged; the proof drives the operator's `execute()` over a scratch sqlite with the real 0058 schema and the real S2 writers.

## What the operator does

1. `--status` (read-only): schema verdict, both authority markers, legacy/shadow/claim/ledger counts, the seed gap, the operator pin, and a decision (`ready_for_preflight`, `ready_for_passes`, `authority_not_legacy`, `schema_not_ready`).
2. `--preflight` (read-only): one consistent snapshot — Person authority mode/generation, Film/Person marker, owner-review generation and every Person revision are read before and after the evidence tables (three attempts, then `snapshot_unstable`) — over legacy ∪ shadow facts with the writers' verified-Film definition mirrored exactly, owner `same` edges from the S5 snapshot, the full S3 plan, competing claims and validation-SQL counts. With `--state-dir` it also saves `baseline.json`/`facts.json` locally (never in the repository).
3. `--seed`: the 1:1 materialization no earlier card delivered (the shadow is written per standing write since AIR-755; historical legacy rows predate it). Keyset batches (default 500 legacy ids) of the exported S4 statements — admission by native sibling, name aliases, legacy-source credits suppressed where a named source already holds the credit, redirects, native-first claims — fenced in-batch on the authority generation/mode and the Film/Person generation; then typed legacy keys missing from the shadow through `writeRecordEvidence` with the S4 `shadowRecordOf` mapping. Unmappable legacy schemes (in production, per the dated AIR-755 census, all legacy keys are `letterboxd-role`) are verified absent from the shadow, never coerced. Idempotent and resumable; a failed batch stops for readback.
4. `--run`: resumable passes — causal delta against the saved baseline, otherwise the full recomputed plan — through `mergePersons`/`splitPerson` with live revisions only; a precondition/revision refusal recomputes, a repeated refusal or any other writer refusal stops. Ends at a complete full plan, then validates at a fresh watermark (claims parity, validation SQL, lossless facts against the saved baseline facts).
5. `--validate`: the same final-watermark validation as a standalone read-only readback.

## Offline proof (scratch sqlite, real writers)

The test world is legacy-shaped (no shadow rows) with the realistic persisted shapes of AIR-754 plus the production-like `letterboxd-role` keys:

| Scenario | Outcome |
| --- | --- |
| `--status`/`--preflight` before seeding | Read-only decision and plan over the 1:1 baseline (4 ready units); zero batches sent; verified-Film mirror proven (trusted-row film verified, conflicting-trusted film not) |
| Wrong operator pin | Refused before any readback-driven write; nothing seeded |
| `--run` before `--seed` | `seed_incomplete`, nothing sent |
| `--seed` (batch size 4) | Every legacy record admitted, native siblings joined to their holder in-batch; typed legacy evidence written (7 records), `letterboxd-role` absent from the shadow; non-name aliases and legacy-source credits lossless; native claims correct, two-holder bridge key claimless until merged; legacy tables byte-identical counts |
| `--seed` rerun | No-op: zero evidence written, all counts unchanged |
| `--run` with a lost response on the second writer commit | Stops `writer_refused` (`film_person_unavailable`) with exactly one durable ledger row; rerun resumes and completes; validation green (claims parity, validation SQL 0, facts lossless) |
| Completion state | Clint's four records one Person; bridge and co-credit pairs merged; namesakes and the wrong bridge untouched; one computed competing key remains a candidate, never a claim; authority still `legacy`/0 |
| Causal delta after completion | A new bridged pair arriving through legacy + `--seed` is applied by the next `--run` from the delta (`via: delta`), then validated |
| Owner `same` without evidence | `done:false`, `pendingOwnerSame: 1`, zero merges — never reported complete; a baseline saved before seeding is refused (`baseline_before_seed`) |

Neighbours re-run green at preparation: `canonical-person-writers-shadow`, `canonical-person-reconciliation`, bundle-scope checks and the test-classification registry.

## Limits and known stop behaviour (for the GO decision)

- **Not proven at production scale.** The Worker/runtime cost of the writers is proven offline (AIR-754); the operator's snapshot reads 2000-row keyset pages over REST, and its full-plan recomputation per pass is the real cost driver. The preflight totals (ready units, classifications, `paramBytes` exceptions) are the evidence for sizing the window; no census was run for this preparation and none is needed beyond that preflight.
- **Snapshot stability under live writers.** A snapshot whose Person revisions move three times is refused (`snapshot_unstable`); under continuous standing-writer traffic the window may need to be chosen where revision movement is sparse. Film verified state is not part of the snapshot proof: it is re-fenced by the writers per unit, so the worst case is a refusal and recompute.
- **A `paramBytes` unit has no continuation** (AIR-754 bounds): the preflight must report every one; such a human is an owner disposition, and O2 cannot be declared complete while one remains.
- **Owner `same` decisions** the decision-less S2 writers cannot prove stay `pending_owner_same` (S5 owner commands are a separate path, not exercised here); likewise a typed legacy key missing on an already-shadowed record stops the run (`typed_legacy_gap_for_shadowed`) rather than letting plan and writer judge different evidence.
- **Validation failure after committed passes** (e.g. a legitimate standing-writer credit retraction appearing as a lost fact) stops with the named check; the disposition is causal diagnosis and a rerun, never editing facts or forcing the check.

## The operation an owner GO would approve (exact sequence)

From a checkout whose `scripts/canonical-person-o2-production.mjs` hashes to the pin above, with the D1 token environment the other operators use, in one window (no Film pause, no flag/Task/marker/access change — the writers' own fences are the only coordination):

```
node scripts/canonical-person-o2-production.mjs --target iptv --status
node scripts/canonical-person-o2-production.mjs --target iptv --preflight
node scripts/canonical-person-o2-production.mjs --target iptv --seed --confirm seed --operator-sha256 02140f5f9f09e6b8a05878f28016a035f81ceb23d4e14508c0c61853f74af33b --at <UTC-ISO>
node scripts/canonical-person-o2-production.mjs --target iptv --preflight --state-dir <STATE_DIR>
node scripts/canonical-person-o2-production.mjs --target iptv --run --confirm run --operator-sha256 02140f5f9f09e6b8a05878f28016a035f81ceb23d4e14508c0c61853f74af33b --at <UTC-ISO> --state-dir <STATE_DIR>
node scripts/canonical-person-o2-production.mjs --target iptv --validate --state-dir <STATE_DIR>
```

Expected results: preflight reports the plan classifications (any `continuation_required`/`pending_owner_same`/`unproven` is an owner-visible disposition before seeding, not after); seed ends `missingAfter: 0` with legacy counts unchanged; run ends `done:true` only when the full plan is complete and validation is green, otherwise `done:false` with the blocker report; validate independently re-proves claims parity, zero validation-SQL violations and lossless facts. Rollback stays the ledger (split reverting a merge), each undo its own approved operation; code rollback does not revert D1. Full stop conditions: the [reconciliation runbook](../runbooks/canonical-person-reconciliation.md#the-o2-operator-air-762-preparation-dormant).

## Documentation impact

Updated: [reconciliation runbook](../runbooks/canonical-person-reconciliation.md) (operator section + status), [Canonical Person reference](../../reference/domain/canonical-person.md) (O2 operator subsection), [D1 schema contract](../../reference/data/d1-schema.md) (reconciliation reads), and both evidence indexes. No Mermaid diagram changed; no schema change.
