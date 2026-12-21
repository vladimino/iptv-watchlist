# Personal G3 Stage B: delta catch-up, parity and the atomic flip (ADR 0246, AIR-907)

**Status: offline preparation only. This page does not authorize a freeze, catch-up, flip, import, or schema apply.** The Worker bundles `src/personal-diary.js` and `src/personal-stage-b-route.js`. Until a Stage B flip is recorded the Diary documents remain the authority and the route returns not-handled. After B is open at its flip generation, Ratings reads and writes of `letterboxd/diary/history.json`, `letterboxd/diary/state.json` and `enrichment/removal-rating-lookups.json` use the I4 rows and do not fall back to the fenced documents. A recorded flip that is not open fails closed. A deploy of this route does not freeze, catch up, flip, or write production data. Stages A and C are not updated. Stage C reservation documents stay under their previous authority. The offline cutover, freeze and import operators stay unbundled.

Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 6.1 B, 6.2–6.4 and 14. The delta rules are [G2 Stage B](personal-diary-import.md). The G2 import this catch-up sits on is AIR-906 (accepted; live catch-up and flip need their own exact owner GO). Freeze files from that run are not reconstructed here.

## What is delivered

| Piece | Role |
| --- | --- |
| `src/personal-diary-cutover.js` | Plans a cutover from the imported baseline plan and a later frozen Diary plan (`planDiaryDelta`). Applies only the safe delta while Stage B has no recorded flip. Added viewings, lookups and refs reuse the G2 INSERT units; mutable rows are CAS-updated. A pending viewing attributed in the later plan is promoted. Order is viewings, then the removal queue, then the cursor LAST. Writes no `personal_fact` row. Proves B-only parity. Flips Stage B in one batch. |
| `scripts/personal-diary-cutover.mjs` | Writes the full artifact. Requires `--pins`, `--package` and `--freeze`. The package is verified with `verifyPackage`, and the later plan is regenerated from the freeze. Both digests are inside `plan.digest`. It has no apply command and no synthetic switch. Recovered base: `plan-recovered <next-plan.json> --retained <private capture file> --capture-sha256 <pin> --pins --freeze` (no `--package`, no `--synthetic`, no `--apply`). |
| `scripts/personal-diary-cutover-production.mjs` | The owner-gated operator: `--print-pins`, `--status`, `--catch-up`, `--flip`. Catch-up and flip require `--expect` (the plan digest) and `--closure` (the operator closure digest from `--print-pins`). A recovered-base cutover also needs `--retained` and `--capture-sha256`; the JSON never carries the bytes. Default invocation is `liveExecution: false`. Reads go through `createPublishedBinding(...).prepare(sql).bind()` before `first()` or `all()`. A lost batch is `outcome_unknown` and is not retried. Not executed by this delivery. |
| Recovered base (offline) | `planDiaryCutover(null, nextPlan, {recovered:{bytes,captureSha256}, approved, nextFreeze})` plans the catch-up from a retained capture of the imported I4 rows when the G2 plan and package are lost. The original `planDiaryCutover(basePlan, nextPlan, {baselinePackage})` path is unchanged; the two variants never mix (`base_variant_mixed`; a recovered plan is never synthetic). The recovered plan (`version: 2`, `base.kind: 'recovered'`) binds the capture SHA-256 and the accepted G2 commitment into `plan.digest`, with `basePlanDigest: null`; no base plan or package is fabricated. Pending and excluded keys that I4 does not store stay unrecovered (`pendingRecovered: false`, `excludedRecovered: false`); a later-attributed viewing is `viewings.added`, not a guessed `pending.promoted` key. The hasher reorders captured `personal_removal_ref` values into the later freeze's overlapping document-array order (`nextPlan.refs`); primary-key order is not the accepted package order. Production uses the compiled `ACCEPTED_AIR_906` envelope; a test envelope needs a symbol that JSON, the CLI and the operator cannot construct. Details: [Diary import runbook, 6a](personal-diary-import.md#6a-recovering-the-baseline-commitment-when-the-private-package-is-lost-offline-only). Not authorized or executed. |
| Drain and fence | Quiet window: the approved ratings generation is the catch-up and flip guard. A legacy write that commits after the freeze and moves that generation refuses (`ratings_generation_moved`). No new drain switch is added. After the flip, `sliceFenceStatement('B')` refuses writers of `letterboxd/diary/history.json`, `letterboxd/diary/state.json` and `enrichment/removal-rating-lookups.json`. Stage C writers are not fenced by the B flip. |
| `tests/personal-diary-cutover.mjs` | Scratch D1 on the real migration chain: G2 apply, viewing add plus pending promotion, lookup and cursor change, replay, cursor last, parity, facts unchanged, flip with Stage A already open, C unchanged, B slice fence refuses after the flip, C fence still passes, generation-moved and other-stage-moved refusals, roll-forward after a held marker, and the production-shaped absent B row (flip opens generation 1). |
| `tests/personal-diary-recovered-cutover.mjs` | Scratch D1 on the real migration chain: recovered commitment from imported I4 rows, PK order of ≥2 refs per lookup mismatches the package while freeze overlapping document order matches, honest unrecovered pending/excluded, later-attributed viewing as `viewings.added`, catch-up/parity/flip, JSON cannot carry retained bytes, CLI has no synthetic/package/apply switch, production envelope refuses a scratch capture. |
| `tests/personal-diary-cutover-operator-bind.mjs` | Real `createPublishedBinding` with a fake adapter: unbound `prepare().first()` / `.all()` are absent, and the operator `--status` and Stage B / ratings preimage reads succeed only through `.bind()`. |

The planner and the operator are not imported by the Worker or `build.mjs`. A deploy does not run them.

## Pins the production cutover must name

The accepted AIR-906 import remains the baseline. A later scoped freeze is its own L0 read GO. The GO names the imported `packageDigest`, `manifestDigest`, the later plan digest, the ratings generation, and the A/C stage image.

`planDiaryCutover` binds the two plan digests (or, on the recovered path, `basePlanDigest: null` plus the capture SHA-256 and the accepted G2 commitment), the delta digest and the approved ratings generation plus the A/C stage image. A live generation or other-stage pin that differs is `ratings_generation_moved` or `other_stage_moved`; the flip does not adopt the live value. Tests pass a symbol the CLI cannot construct.

Accepted AIR-906 later-delta evidence (history, not a live claim for a new freeze): delta digest `83937a679f50fb73ed0f568c731c5352d58810eb2c22a8c4aff9738e38431363`, `safeForCatchUp` true, rows unchanged, Stage B absent. A new freeze that changes those rows needs its own plan.

## Sequence (not authorized)

1. A new scoped read-only freeze of the live Diary documents, planned with the existing dry run. The base plan is the plan of the imported G2 package, not a new import. The freeze itself is its own L0 read GO.
2. `planDiaryCutover`. Any blocker (`safeForCatchUp: false`) stops the operation. A pending viewing attributed in the later plan is promotion, not a blocker.
3. Catch-up while Stage B is absent or `closed` with `flip_generation` null. Statements are guarded by the G2 import guard plus the pinned ratings generation. A replay of a row that already matches the later plan writes nothing. A row that matches neither the baseline nor the later plan is `catchup_conflict`. Facts stay Stage A.
4. Parity compares viewing, lookup, ref, control and cursor content (not only keys). A mutated plan or delta after planning is `plan_substituted` or `delta_substituted`.
5. Quiet window: the approved ratings generation is the flip guard. The legacy B writers already carry `sliceFenceStatement('B')`. No new drain switch is added.
6. One batch: the Stage B row becomes `open` at `generation = flip_generation` (insert generation 1 when the row is absent, otherwise increment) and the compat generation bumps once. A and C are counted and compared in that batch and are not updated. A must already be open. Stage C reservation documents are not written.

## Holdpoints (owner)

- The new freeze is its own L0 read GO.
- Catch-up is one L3 GO naming the baseline pins (the exact cutover `--expect` digest and the Stage B `closureDigest` from `--print-pins` on the delivered checkout), the later plan digest, the ratings generation, and the A/C image. For a recovered base the GO also names the independent capture SHA-256 and `--retained` private file; it does not name reconstructed plan or package bytes.
- The flip is a separate L3 GO. The Worker I4 route is inert until that flip; this page still does not authorize the flip.
- Before the flip, a failed catch-up leaves the legacy documents authoritative. After a recorded flip the marker is roll-forward only: a held or mismatched generation is `unavailable`, not a return to the documents. Code revert does not undo the row.
- G4 observes a natural writer on the new authority. This page does not. AIR-908 is not started here.

## Stop rules

`delta_blocked`, `catchup_conflict`, `catchup_after_flip`, `parity_failed`, `ratings_authority_not_open`, `ratings_generation_moved`, `other_stage_moved`, `stage_a_not_open`, `roll_forward_only`, `film_missing`. A lost reply is classified by reading the Stage B row and the parity set again, not by a second flip.
