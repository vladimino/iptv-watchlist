# Predictions migration control: migration 0068 apply plan (S1_APPLY, `--window v67`)

> **Current delivery policy (13 Dec 2026):** this runbook records the historical operation and its approval sequence. Do not reuse its generic pre-merge apply-GO requirement for new migrations. Follow the [current global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068): an owner-assigned, technically ready migration is delivered without a separate merge GO; the exact apply GO is required before execution. Historical pins, actual approvals and domain-specific operational holdpoints remain unchanged.

**Status:** **applied on 7 Dec 2026 at 15:56 UTC** ([evidence](../evidence/prediction/air-863-p18-s1-apply-2026-12-07.md)); this page is the plan the operation followed, kept as the reference of the window. Originally offline preparation for [AIR-863](https://trello.com/c/bSQOfx7l) (S1_APPLY of [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 16, node P18). The apply needed, and had, an exact owner GO. Nothing here applies, enables, fences, schedules or changes a flag; the apply needs its own exact owner L3 GO that names the two digests and the quiet-proof expiry below, recorded before the numbered `0068` file merges (the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)). The schema contract is [prediction-migration-control-contract.md](../reference/data/prediction-migration-control-contract.md); the later closure is [prediction-cutover-closure.md](prediction-cutover-closure.md).

## What it is

The same operator as the [v38–v54](d1-migration-window-v38-v54.md), [v56](d1-migration-window-v56-v57.md) and [v58–v67](d1-migration-window-v58-v67.md) windows, `scripts/d1-migration-window-production.mjs`, with a fourth manifest selected by `--window v67`: one file, one target.

| Piece | Value |
| --- | --- |
| File | `migrations/0068_prediction_migration_control.sql`, 21,121 bytes, SHA-256 `1c0a4254ebefa70221b5547e6d75f4192743684a8b2d4ec25c0a7491fedad80f`, Git blob `d71dc0af5f06945419a0b076027dd210993ac14d` (the unchanged reviewed file; the operator sends its 43 extracted statements as one atomic batch) |
| Reference | `scripts/d1-migration-window-v67-reference.json`: the exact fingerprint of every object at v67 and the 0068 delta, generated from the unchanged chain on scratch SQLite and required equal to the regenerated value by `tests/d1-migration-window-v67.mjs`. Its digest is part of the manifest digest. |
| Alternate | The prior accepted [AIR-873](d1-migration-window-v58-v67.md) alternate only: `canonical_producer_chain` at the derived fingerprint `a26493a21c2a2b71` (the table after 0067), under the recorded V58 owner decision A. 0068 does not touch the table, so the same fingerprint is the only accepted one before and after. No other object, hash or range; the drift tolerance is not broadened. |
| Digests the GO names | `--manifest-sha256` = `v67ManifestSha256()` (file pin and reference) and `--operator-sha256` = the operator file digest. Both are printed by `--status` and change with any edit. |

## Commands

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v67 --status
```

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v67 --apply --through 68 --start 67 --confirm apply --manifest-sha256 <64 hex> --operator-sha256 <64 hex> --quiet-until <UTC ...Z>
```

`--status` is strictly read-only (a `SELECT` per fact, zero writes). `--apply` exists only with the exact pins and a future `--quiet-until` of the plan; a second `--apply` after success is refused (`start_mismatch`), never re-applied.

## Scope: the affected writers, not the platform

The window reads the schema contract and the full schema definition (unchanged, verified against the pinned reference) and **only** `prediction_domain_authority` and `prediction_aux_authority` plus the Predictions facts below. It does not call the historical whole-platform state read, so another domain's marker, control row or generation changing between the observations or after the batch is neither an `intervening_write` nor a `write_uncertain` (regression in `tests/d1-migration-window-v67.mjs`). The affected writers are the Predictions domain, aux and recovery writers: the window rebuilds the two single-row markers (`prediction_domain_authority`, `prediction_aux_authority`) under their own names and adds the control and journal tables. It therefore requires only Predictions facts. It does **not** require Producer, Discovery, projector, import or enrichment quiet, has no hourly-tick guard and adds no global quiet ritual.

## Preflight (every fact read again after the bookmark, immediately before the batch)

1. **Predecessor.** `schema_contract` is one row, version exactly 67, and every object matches the v67 reference (the file's own guard re-checks the shape inside the batch).
2. **Leases by real expiry and owner, not by row count.** Each `prediction_lease` row is listed by `name`, `expires_at` and a bounded owner hint from its document (never the token). A row whose `expires_at` is in the future is a live writer: `prediction_busy`, with the lease name and expiry. An expired row is reported and does not stop the apply. A non-numeric expiry is `state_unreadable`, never idle.
3. **In-flight puts.** `prediction_domain_intent` must hold no row (`prediction_intent_in_flight`): an intent is an R2 put that has not settled.
4. **Markers preserved and not fenced.** Both markers are single rows and not `fenced`; every column is recorded and must be identical after the batch (mode, generation, queue and profile generation, `writes`, `activated_at`).
5. **Targeted drain.** The Prediction Scheduled Tasks (runner and batch) are external and invisible to D1. The plan's `--quiet-until` is the owner's attestation that they are paused or idle until that instant; the operator refuses at the boundary after the final read when the expiry has passed (`quiet_proof_expired`) and when the observation is older than 60 s (`preflight_stale`).
6. **Recovery point.** One Time Travel bookmark (`before68`) is read before the final reread and reported with the result. A data restore is a separate decision.

## One atomic batch, then the readback

One batch of the 43 statements, bound to nothing, zero retries. Then, with no retry and no restore on any mismatch:

| Check | Expected |
| --- | --- |
| Version and contract | exactly one `schema_contract` row, version 68 |
| Chain | every object equals the v68 reference (the new objects present, the two `*_save_v68` scratch tables absent) |
| Markers | identical to the before-image in every column; neither `fenced` |
| Predictions data | the CAS rows, the recovery revision and the row counts and high-water marks of the queue, pointer, fingerprint, lineage, profile, run, outbox, recovery cohort and recovery intent tables unchanged |
| Control | one row: `open`, `journal_active = 0`, `fence_epoch = 0`, `new_commits = 0`, all baselines 0, no recorded `fenced_*_mode` |
| Journal | `prediction_change_commit` and `prediction_change_journal` empty |

## What stops, and what it means

| Reason | Meaning | Write state |
| --- | --- | --- |
| `prediction_busy`, `prediction_intent_in_flight`, `quiet_proof_expired`, `preflight_stale`, `intervening_write`, `start_mismatch`, pin or digest mismatch, `predecessor_unverified`, `partial_schema`, `baseline_not_inert` | refused before the send | none |
| `statement_failed` | the batch was rejected and the readback equals the before-state | none (proven) |
| `write_uncertain` | the response was lost, the readback is unreadable or differs | unknown: stop; a new `--status` and an owner decision; **never** an automatic retry or restore |

## Snapshot observed on 7 Dec 2026 14:23:25 UTC (a snapshot, not a preflight)

Read-only, five `SELECT`s, zero writes, reported by the owner review: database `iptv` UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, schema 67, Worker version `e8a9fe97-855f-4ab6-ac3d-a565a5c25a64` serving 100%, domain marker `d1` / `held` at generation 53395 with queue generation 4077 and profile generation 0, aux marker `d1` at generation 2, the new objects absent, two `prediction_lease` rows. The apply re-reads all of this; the two lease rows are judged by their actual expiry and owner at that time. Every value above must be re-observed, not assumed.

## What the GO must contain

The GO is recorded **before the numbered `0068` merges** and names the reviewed candidate head (the exact head at which independent review and CI passed, recorded by the Controller), not a future merged head. Its digests are concrete values, with no placeholder:

| Pin | Value at this package |
| --- | --- |
| `0068` file SHA-256 / Git blob | `1c0a4254ebefa70221b5547e6d75f4192743684a8b2d4ec25c0a7491fedad80f` / `d71dc0af5f06945419a0b076027dd210993ac14d` |
| `--manifest-sha256` (file pin and v67 reference) | `50c2ac146642c73fa41e614b630b379fce99c3577d47dfe07c955417b6f68813` |
| `--operator-sha256` (operator file) | `f2fd01627db9045a258d419eb5869038c4ded1edf16adc36fd18bed7809a7df2` |
| v67 reference file SHA-256 | `f8de5fcf7739492c041d9de58d0b6ec6345ad97a9509f6900df039bdd9b1e183` |

Any later edit of the operator, the reference or the migration changes these values and needs a new review and a new GO. After the merge, `--status` is run again and its printed digests, `filesPinned` and bytes must equal the values above before the apply; a difference is a stop. The GO also names the `--quiet-until` instant and the owner's attestation behind it, which must cover the whole apply **and its readback** (the 60 s preflight, the batch and the readback), and the Worker version serving at the time. It states that no enable, fence, flag, Task or Access change is included; the operator makes no Task change. ENABLE and the S2 writer integration remain separate cards.

The operator pin in the table above is the historical GO value for this already-applied window (equal to the apply evidence); it is deliberately not identified with the operator file's current digest, which legitimately changes as later windows extend the shared operator.

## Acceptance after the readback

Record the result JSON (bookmarks, before-image, readback) in a dated evidence note under `docs/evidence/prediction/`, update the [migration registry](../../migrations/README.md) row from "Not applied" to the applied date, and run the read-only status once more to see `already_at_target`. Acceptance of S1_APPLY is exactly this readback; it does not enable, fence or change any behaviour (`journal_active = 0`, the control row `open`, the legacy authority unchanged).

## Offline proof

`tests/d1-migration-window-v67.mjs`: the pins and the reference equal the regenerated one; the arguments; the read-only status; a populated predecessor shaped like the snapshot above applied with every marker, CAS row, queue row and lease row preserved and the control row inert; the accepted alternate and nothing else; each refusal leaves the database byte-equal; the atomic failure, the lost response, a wrong readback, the quiet-proof expiry and an intervening Predictions write.
