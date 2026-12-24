# Personal G3 Stage C: delta catch-up, parity and the atomic flip (ADR 0246, AIR-912)

> **Retired (AIR-1039). Historical record only; do not run anything on this page.** Stages A, B and C are flipped, so the freeze, package, import, catch-up and flip code this page describes (the `personal-*` modules under `src/` and their operator scripts, except the planner `src/personal-baseline.js` and its dry run) was removed. The text and the code remain in git history.

**Status: the G3 flip procedure on this page is historical preparation. This page does not authorize a flip, an import, or a schema apply.** After Stage C is open, the Worker route in `src/personal-stage-c-route.js` writes the I5b control rows and does not write the fenced legacy documents. Numbered migrations 0089 (`working_json`) and 0090 (`personal_import_chunk_candidates`) were assigned and applied to production D1 on 21 Dec 2026; do not re-apply. A deploy does not apply migrations. See [the historical 0089/0090 apply plan](personal-stage-c-schema-0089-0090-apply.md). Stages A and B are not updated by this route.

Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 6.1 C, 6.2–6.4, 10 and 14. The delta rules are [G2 §6](personal-control-import.md#6-delta-to-g3-verified-nothing-applied). The G2 import this catch-up sits on is [AIR-911](personal-control-import.md) (code-only; the live import is a later holdpoint of this card, not executed here).

## What is delivered

| Piece | Role |
| --- | --- |
| `src/personal-control-cutover.js` | Plans a cutover from the imported baseline plan and a later frozen control plan (`planControlDelta`). Applies only the safe delta (added rows via the G2 INSERT units; CAS updates of mutable diary/archive/candidate/executor/orchestration/run/manifest rows) while Stage C has no recorded flip. Sealed intents, items, facts and receipts are insert-only; a change that is not an exact replay is `catchup_conflict`. A pending unsealed intent that is sealed in the later plan is promoted, not a blocker. Proves C-only parity. Flips Stage C in one batch. |
| `scripts/personal-control-cutover.mjs` | Writes the full artifact. Requires `--pins`, `--package` and `--freeze`. The package is verified with `verifyPackage`, and the later plan is regenerated from the freeze. Both digests are inside `plan.digest`. It has no apply command and no synthetic switch. |
| `scripts/personal-control-production.mjs` | The owner-gated operator: `--print-pins`, `--status`, `--catch-up`, `--flip`. Catch-up and flip require `--expect` (the plan digest) and `--closure` (the operator closure digest from `--print-pins`). Reads go through `createPublishedBinding(...).prepare(sql).bind()` before `first()` or `all()`. A lost batch is `outcome_unknown` and is not retried. Not executed by this delivery. |
| Reservation re-point | `reservationGuard(checkId)` in `src/personal-guards.js` builds the I5b rows form (the `ratings_domain_cas` wrapper over `personal_diary_identity.reservation_check_id`, requiring C open at its flip generation). It is the only reservation form; the document form is retired (AIR-1039). |
| `tests/personal-control-cutover.mjs` | Scratch D1 on the real migration chain: G2 apply, a diary add plus pending→sealed promotion catch-up, replay, parity, flip with Stage A already open, B unchanged, document reservation is refused as `invalid_guard`, rows reservation passes, generation-moved and other-stage-moved refusals, roll-forward after a held marker. |
| `tests/personal-control-operator-bind.mjs` | Real `createPublishedBinding` with a fake adapter: unbound `prepare().first()` / `.all()` are absent, and the operator `--status` and Stage C / ratings preimage reads succeed only through `.bind()`. |

The planner and the operator are not imported by the Worker or `build.mjs`. A deploy does not run them.

## Pins the production cutover must name

There is no live G2 import yet; the live freeze and import remain a later L3 holdpoint of this card. When that import exists, the GO names its `packageDigest`, `manifestDigest`, row/chunk counts, the later plan digest, the ratings generation, and the A/B image.

`planControlCutover` binds the two plan digests, the delta digest and the approved ratings generation plus the A/B stage image. A live generation or other-stage pin that differs is `ratings_generation_moved` or `other_stage_moved`; the flip does not adopt the live value. Tests pass a symbol the CLI cannot construct.

## Sequence (not authorized)

1. A new scoped read-only freeze of the live legacy control documents, planned with the existing dry run. The base plan is the plan of the imported G2 package, not a new import. The freeze itself is its own L0 read GO.
2. `planControlCutover`. Any blocker (`safeForCatchUp: false`) stops the operation. A vanished unsealed intent that is now sealed (intent + receipt in the later plan) is promotion, not a blocker.
3. Catch-up while Stage C is absent or `closed` with `flip_generation` null. Statements are guarded by the G2 import guard plus the pinned ratings generation. A replay of a row that already matches the later plan writes nothing. A row that matches neither the baseline nor the later plan is `catchup_conflict`. Immutable sealed rows are never UPDATEd.
4. Parity compares diary, backlog, archive, candidate, intent, item, fact, receipt, manifest keys, executor, orchestration and run content (not only keys). A mutated plan or delta after planning is `plan_substituted` or `delta_substituted`.
5. Quiet window: the approved ratings generation is the flip guard. A legacy write that commits after the freeze and moves that generation refuses the flip (`ratings_generation_moved`) and leaves the legacy authority in place. The legacy writers already carry `sliceFenceStatement('C')`, which fails once `flip_generation` is set. No new drain switch is added.
6. One batch: the Stage C row becomes `open` at `generation = flip_generation` (insert generation 1 when the row is absent, otherwise increment) and the compat generation bumps once. A and B are counted and compared in that batch and are not updated. A may already be open. The rows-form reservation starts to pass; the document form is refused as `invalid_guard` at any time (removed by AIR-1039).

## Holdpoints (owner)

- The new freeze is its own L0 read GO.
- Catch-up and the flip are one L3 GO naming the baseline pins (the exact cutover `--expect` digest and the Stage C `closureDigest` from `--print-pins` on the delivered checkout), the later plan digest, the ratings generation, and the A/B image.
- Before the flip, a failed catch-up leaves the legacy documents authoritative. After a recorded flip the marker is roll-forward only: a held or mismatched generation is `unavailable`, not a return to the documents. Code revert does not undo the row.
- G4 observes a natural writer on the new authority. This page does not. Marker flip retries/reset and G4 are not this step.

## Stop rules

`delta_blocked`, `catchup_conflict`, `catchup_after_flip`, `parity_failed`, `ratings_authority_not_open`, `ratings_generation_moved`, `other_stage_moved`, `roll_forward_only`, `film_missing`. A lost reply is classified by reading the Stage C row and the parity set again, not by a second flip.
