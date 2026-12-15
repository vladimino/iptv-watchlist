# Personal G3 Stage A: delta catch-up, parity and the atomic flip (ADR 0246, AIR-903)

**Status: prepared offline. Nothing here has run against production, and this page authorizes none of it.** Legacy Ratings documents stay the only Personal authority until a separate owner L3 GO names this flip. Stages B and C are not part of it. Natural acceptance of the new writers is AIR-904, not this preparation.

Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 6.2–6.4, 7.1 and 14. The delta rules are [G2 §6](personal-baseline-import.md#6-delta-to-g3-verified-nothing-applied). The listing seal this flip requires is [AIR-901](watchlist-authority-d1.md).

## What is delivered

| Piece | Role |
| --- | --- |
| `src/personal-baseline-stage-a-cutover.js` | Plans a cutover from the imported baseline plan and a later frozen plan (`planBaselineDelta`). Applies only the safe delta (added or comparator-newer facts and floors, added history, observations and lineage) while Stage A has no recorded flip. Proves parity against the later plan. Flips Stage A in one batch. |
| `scripts/personal-stage-a-cutover.mjs` | Prints that plan from two plan files. There is no apply command. |
| `tests/personal-stage-a-cutover.mjs` | Scratch D1 on the real migration chain: replay, a blocked delta, listing and generation refusals, pre-flip reader `unavailable`, post-flip typed read and consumer authority `d1`, the legacy slice fence, roll-forward after a held marker. |

The Worker and `build.mjs` do not import the module.

## Pins the production cutover must name

The imported baseline this preparation is for (AIR-902, 15 Dec 2026; private bundle, not in git):

| Pin | Value |
| --- | --- |
| packageDigest | `929e976fa0f4b37c828246c6a31a0f5f3257ce8eed494739d03830cd502087fa` |
| manifestDigest | `dba0be548e54766e83bb5f5297114ff924442749377b3bc516900ff138142fb9` |
| rows / chunks | 8091 / 209 |

`planStageACutover` accepts that object, or `{synthetic:true}` for a fixture. Any other pin is `baseline_pin_mismatch`. This checkout does not hold the private freeze; do not rebuild that baseline to satisfy the pin.

## Sequence (not authorized)

1. A new scoped read-only freeze of the live legacy documents, planned with the existing dry run. The base plan is the plan of the imported package, not a new import.
2. `planStageACutover`. Any blocker (`safeForCatchUp: false`) stops the operation. No second planner and no producer stop outside the existing slice fence.
3. Catch-up while Stage A is absent or `closed` with `flip_generation` null. Statements are guarded by the G2 import guard. A replay of a row that already matches the later plan writes nothing. A row that matches neither the baseline nor the later plan is `catchup_conflict`.
4. Parity: fact, floor, history, lineage and open-observation sets equal the later plan. Floor content is the later plan's; the live fact writer is what serves after the flip.
5. Quiet window: the flip pins `ratings_domain_authority.generation`. A legacy write that commits after that read fails the guard (`ratings_generation_moved`). The legacy writers already carry `sliceFenceStatement('A')`, which fails once `flip_generation` is set. No new drain switch is added.
6. One batch: the Stage A row becomes `open` at `generation = flip_generation` (insert generation 1 when the row is absent, otherwise increment), the compat generation bumps once, and the sealed listing capability's `captured_through` must equal `watchlist_current.version`. B and C are counted and compared in that batch and are not updated. Readers (`readFilms`, `readPersonalConsumerAuthority`) and `writeObservation` follow that marker; until it is open they do not serve the rows.

## Holdpoints (owner)

- The new freeze is its own L0 read GO.
- Catch-up and the flip are one L3 GO naming the baseline pins above, the later plan digest, the ratings generation, the listing generation and `captured_through`, and the B/C image.
- Before the flip, a failed catch-up leaves the legacy documents authoritative. After a recorded flip the marker is roll-forward only: a held or mismatched generation is `unavailable`, not a return to the documents. Code revert does not undo the row.
- G4 (AIR-904) observes a natural writer on the new authority. This page does not.

## Stop rules

`delta_blocked`, `catchup_conflict`, `catchup_after_flip`, `parity_failed`, `listing_not_sealed`, `ratings_authority_not_open`, `ratings_generation_moved`, `other_stage_open`, `roll_forward_only`. A lost reply is classified by reading the Stage A row and the parity set again, not by a second flip.
