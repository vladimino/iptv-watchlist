# Personal G3 Stage A: delta catch-up, parity and the atomic flip (ADR 0246, AIR-903)

> **Retired (AIR-1039). Historical record only; do not run anything on this page.** Stages A, B and C are flipped, so the freeze, package, import, catch-up and flip code this page describes (the `personal-*` modules under `src/` and their operator scripts, except the planner `src/personal-baseline.js` and its dry run) was removed. The text and the code remain in git history.

**Status: prepared offline. Nothing here has run against production, and this page authorizes none of it.** Legacy Ratings documents stay the only Personal authority until a separate owner L3 GO names this flip. Stages B and C are not part of it. Natural acceptance of the new writers is AIR-904, not this preparation.

Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 6.2–6.4, 7.1 and 14. The delta rules are [G2 §6](personal-baseline-import.md#6-delta-to-g3-verified-nothing-applied). The listing seal this flip requires is [AIR-901](watchlist-authority-d1.md).

## What is delivered

| Piece | Role |
| --- | --- |
| `src/personal-baseline-stage-a-cutover.js` | Plans a cutover from the imported baseline plan and a later frozen plan (`planBaselineDelta`). Applies only the safe delta (added or comparator-newer facts and floors, added history, observations and lineage) while Stage A has no recorded flip. Proves parity against the later plan. Flips Stage A in one batch. |
| `scripts/personal-stage-a-cutover.mjs` | Writes the full artifact. Requires `--pins`, `--package` and `--freeze`. The package is verified with `verifyPackage`, and the later plan is regenerated from the freeze. Both digests are inside `plan.digest`. It has no apply command and no synthetic switch. |
| `scripts/personal-stage-a-production.mjs` | The owner-gated operator: `--print-pins`, `--status`, `--catch-up`, `--flip`. Catch-up and flip require `--expect` (the plan digest) and `--closure` (the operator closure digest from `--print-pins`). Reads go through `createPublishedBinding(...).prepare(sql).bind()` before `first()` or `all()`. The flip's sealed-listing check calls `listingParity`, which reads the listing catalogue through `readListingCapability`; that catalogue `SELECT` also binds before `all()`. An unbound catalogue read on this published binding is unreadable and would refuse `listing_not_sealed` even when the live listing is sealed. It verifies the package in the artifact before any write. A lost batch is `outcome_unknown` and is not retried. Not executed by this delivery. |
| Recovered base (AIR-903, offline) | `plan-recovered <next-plan.json> --retained <private capture file> --capture-sha256 <pin> --pins --freeze` plans from the retained capture of the imported rows when the AIR-902 plan and package are lost; the operator then also needs `--retained` and `--capture-sha256` (the JSON never carries the bytes). The plan binds the capture SHA-256 and the accepted AIR-902 commitment into `plan.digest` (`version: 3`, `base.kind: 'recovered'`, `basePlanDigest: null`); the v2 input of the original path is unchanged while a recovered cutover is the fixed v3 envelope (`ACCEPTED_AIR_902`; accepted pins are compiled in, never read from JSON or flags), and the variants never mix. Take the exact pins for the GO from `--print-pins` of both operator scripts on the delivered checkout; the private `--retained` file is read through one descriptor-validated bounded reader. Details and refusal codes: [personal baseline import runbook, 6a](personal-baseline-import.md). Not authorized or executed. |
| `src/personal-stage-a-route.js` | Worker routing. Before the flip it leaves the document writer and the aggregate personal section unchanged. After Stage A is open at its flip generation, rating and watched observations use `writeObservation` and the aggregate section uses `readFilm`. `paintFacts` is an offline overlay of every `personal_fact` row; `derivedViewIndex` must not call it on a user GET. A flipped stage that is not open fails closed. |
| `src/personal-consumer-route.js` | Worker consumer routing. Before the flip the Film page, the enrichment view, the footer and diagnostics keep their legacy Personal terms; the D1 published Finds page does not: since AIR-1039 it has no legacy source and refuses (`published_epg_unavailable`) until Stage A is open at its flip generation. After Stage A is open at its flip generation those surfaces call the I2 adapters. Finds and the footer also read `everListed` after a bound capability⋈pointer pin (no `sqlite_master` listing catalogue); the Film page and enrichment view do not page listing evidence. A moved marker fails closed. AIR-905 (G5) retires leftover A readers (`ratings_view` overlays, Finds consumed SQL, `links.json` as an index) and dead writers (`projectView`, `applyFilmsListScan`, Watchlist `scan_facts`). Physical deletion of tables or R2 objects is a separate owner GO. |
| `tests/personal-stage-a-cutover.mjs` | Scratch D1 on the real migration chain: replay, a blocked delta, listing and generation refusals, pre-flip reader `unavailable`, post-flip typed read and consumer authority `d1`, the legacy slice fence, roll-forward after a held marker. |
| `tests/personal-stage-a-operator-bind.mjs` | Real `createPublishedBinding` with a fake adapter: unbound `prepare().first()` / `.all()` are absent, and the operator `--status` and Stage A / ratings preimage reads succeed only through `.bind()`. |
| `tests/personal-stage-a-listing-bind.mjs` | Real `createPublishedBinding` over a sqlite adapter: the listing catalogue `SELECT` has no unbound `.all()`, `readListingCapability` and `listingParity` succeed on that binding for a sealed listing, `activateListingCapture` binds the same catalogue read, and the GET listing pin binds before `first()`. |

The Worker bundle includes the route, the aggregate exit (the relational claim planner was removed later by ADR 0295). A raw `letterboxd/facts/films/*.json` read after the flip does not return the document. The planner and the operator are not run by a deploy.

## Pins the production cutover must name

The imported baseline this preparation is for (AIR-902, 15 Dec 2026; private bundle, not in git):

| Pin | Value |
| --- | --- |
| packageDigest | `929e976fa0f4b37c828246c6a31a0f5f3257ce8eed494739d03830cd502087fa` |
| manifestDigest | `dba0be548e54766e83bb5f5297114ff924442749377b3bc516900ff138142fb9` |
| rows / chunks | 8091 / 209 |

**Original v2 (needs the AIR-902 plan and package):** those digests are operator input; the domain module does not embed them and does not treat a matching constant as proof. **Recovered v3 (the AIR-902 plan and package are lost):** the accepted AIR-902 commitment is the one fixed, reviewed `ACCEPTED_AIR_902` envelope compiled into the planner, never read from JSON, flags or the CLI; the plan binds `captureSha256`, the accepted-envelope digest and the commitment into `plan.digest`, and the real retained bytes are re-hashed and revalidated against them at every boundary. `planStageACutover` binds the two plan digests, the delta digest and the approved ratings generation plus the sealed listing pins (`generation`, `captured_through`, pointer version, and the legacy fact inventory passed to `listingParity`). A live generation or listing pin that differs is `ratings_generation_moved` or `listing_not_sealed`; the flip does not adopt the live value. Tests pass a symbol the CLI cannot construct. This checkout does not hold the private freeze; do not rebuild that baseline to satisfy a pin.

## Sequence (not authorized)

1. A new scoped read-only freeze of the live legacy documents, planned with the existing dry run. Original v2: the base plan is the plan of the imported package, not a new import. Recovered v3: there is no base plan; the base is the retained read-back capture (private `--retained` file plus an independent `--capture-sha256`), and the lost original plan is not needed.
2. `planStageACutover`. Any blocker (`safeForCatchUp: false`) stops the operation. No second planner and no producer stop outside the existing slice fence.
3. Catch-up while Stage A is absent or `closed` with `flip_generation` null. Statements are guarded by the G2 import guard. A replay of a row that already matches the later plan writes nothing. A row that matches neither the baseline nor the later plan is `catchup_conflict`.
4. Parity compares fact, floor, history and lineage content (not only keys), observation payload where a row exists, and `floorParity`. A fact or floor update is conditional on the baseline observation and, for a fact, its rev. A mutated plan or delta after planning is `plan_substituted` or `delta_substituted`.
5. Quiet window: the approved ratings generation is the flip guard. A legacy write that commits after the freeze and moves that generation refuses the flip (`ratings_generation_moved`) and leaves the legacy authority in place. The legacy writers already carry `sliceFenceStatement('A')`, which fails once `flip_generation` is set. No new drain switch is added.
6. One batch: the Stage A row becomes `open` at `generation = flip_generation` (insert generation 1 when the row is absent, otherwise increment), the compat generation bumps once, and the sealed listing must match the approved pins and `listingParity` with the approved legacy inventory. B and C are counted and compared in that batch and are not updated. The bundled route and `writeObservation` follow that marker; until it is open they do not serve the rows.

## Holdpoints (owner)

- The new freeze is its own L0 read GO.
- Catch-up and the flip are one L3 GO naming the baseline pins above (for a recovered base also the independent capture SHA-256, the exact cutover `--expect` digest and the Stage A `closureDigest` from `--print-pins` on the delivered checkout), the later plan digest, the ratings generation, the listing generation and `captured_through`, and the B/C image.
- Before the flip, a failed catch-up leaves the legacy documents authoritative. After a recorded flip the marker is roll-forward only: a held or mismatched generation is `unavailable`, not a return to the documents. Code revert does not undo the row.
- G4 (AIR-904) observes a natural writer on the new authority. This page does not.

## Stop rules

`delta_blocked`, `catchup_conflict`, `catchup_after_flip`, `parity_failed`, `listing_not_sealed`, `ratings_authority_not_open`, `ratings_generation_moved`, `other_stage_open`, `roll_forward_only`. A lost reply is classified by reading the Stage A row and the parity set again, not by a second flip.
