# AIR-864 Predictions P18 S2: inert journal producer in every legacy writer

7 Dec 2026, offline only: scratch SQLite D1 stand-in over the real migration chain (including 0068) and in-memory R2; no production read or write, no enable, fence, backfill, flag, Task or Access change. Base `main` at implementation start: `bd862201`.

## What was delivered

The S2 producer half of the [migration-control contract](../../reference/data/prediction-migration-control-contract.md): every real legacy writer path on current `main` now carries, in its own guarded D1 batch, the closure guard first (`writerGuardStatement`), the commit head before the source mutation (`commit_id = p18:<stream>:<generation>`), and reconstructible events last (`eventStatements`). While `journal_active=0` the head and events insert nothing and the aux generation does not move (the aux bump is conditional on `journal_active`), so serving behaviour is unchanged; a landed commit-head refusal surfaces as the stream's existing CAS error.

Main stream (`src/prediction-d1.js`): `saveFingerprint` (full row), `savePredictions` (pointer/lineage rows plus removed rows read before the batch), `saveProfile`, `saveQueueDocument` (retry-record diff: added/changed/removed, held at the budget), `saveRun` (run record row), `saveLease` (zero-event head — control state, no journal family exists for a lease). Composed aux statements journal through the composing main group via the `COMMIT_EXTRA.journal` side channel named at the five enrichment composition sites (source revisions at start and drain, stage settle, terminal outbox admissions at stop and complete).

Aux stream (`src/prediction-aux-d1.js`): `mergeStage`/`dropStageRows` (stage diff), `writeSourceAt` (source revision ref + hash), `writeManifest` (manifest ref + payload digest; byte-identical replay journals nothing), `admitOutbox`, `settleOutbox` and `failOutbox` (event only when the transition applies — the documented stale/no-op settles and fails journal nothing), `compactSettled`, and the cap-refusal diagnostics counter (zero-event head). The aux generation moves by `+journal_active` inside the same batch, after the existing marker guard, so aux coverage is exact from ENABLE on without claiming coverage from the counter today.

Recovery stream (`src/prediction-recovery-intent.js`): `confirmCohort` (settled prior intents read under the revision CAS + added intents with their frozen tokens) and `cancelCohort` (per-intent cancelled events; already-cancelled writes nothing).

The full per-path inventory, including explicit non-producers (`prediction-repository.js`, `scripts/` operators, R2 mirrors/sidecars, pure statement builders), is the S2 producer inventory section of the contract page.

## Evidence

`tests/prediction-p18-s2-journal-writers.mjs` (core suite) on the real 0068 schema through the real writer functions:

- inactive: no commit/journal rows, aux generation unchanged, main serving reads unchanged;
- active main: same-content fingerprint regenerations journalled as distinct occurrences with the row digest; `classifyReplay` equivalent vs conflict; pointer/lineage added/changed/removed; queue retry diff add/change/remove with held state; profile and run rows; lease zero-event head;
- active aux: stage hold and the composed drain settle inside a prediction batch (held row deleted, stage event in the main group), source revision, manifest, outbox admit/fail/settle/compact lifecycles incl. the stale-fail no-op;
- active recovery: confirm + cancel journalled per intent;
- `verifyCoverage` exact and complete over main/aux/recovery from the activation baselines;
- fence: writers refuse and journal nothing under `fenced`, service resumes after `reopen`;
- atomic rollback: a colliding commit head aborts the batch before the fingerprint row or the generation moves;
- source audit: every batch-writing function in the three writer modules carries the producer, the five `COMMIT_EXTRA` sites name their events, and the stream-counter writers in `src/` are exactly the three audited modules.

Focused existing suites re-run green on this tree: `prediction-migration-control`, `migration-0068-prediction-control`, `prediction-aux-d1`, `prediction-domain` (its v7 fixture now installs the S1 slice of the real 0068 DDL and its bundle assertion follows the `scopedImports` form), `prediction-commit-fence`, `prediction-change-capture`, `prediction-batch-submit`, `prediction-aux-worker`, `admin-prediction-recovery-api`, `prediction-domain-production`.

## Boundaries

Inert delivery only, after the S1_APPLY read-back (production v68, `journal_active=0`). No ENABLE, backfill, cutover or P8/P11 implementation; P18 Done requires S1/S2 verified against the contract; ENABLE is a separate prerequisite of P8, not of P18 Done. Offline evidence is not production conformance. Code rollback reverts no schema: the journal tables and control row stay inert without the producer.

## Review fix round (8 Dec 2026, independent HOLD on the first PR head)

Four P1 findings addressed without changing the accepted contract's shape: (1) outbox/stage events now claim only changes the same batch demonstrably made — full-row outbox evidence instead of a mutable reference, pre-read gates plus same-batch postcondition fences for admission (payload digest), stage drops/settles (triple gone), settle supersession flips and failOutbox stamps, with the documented no-op semantics preserved sequentially; (2) run/profile evidence is the actual committed row, including elect/profile-switch demotions as their own events; (3) `readJournalPage` may end mid-group (`boundary` flag; a >500-row group from a 600-record queue prune is written atomically and consumed in bounded pages) while `advance`/`resumePass`/`completion` acknowledgement stays boundary-only; (4) while inactive the writers emit only the closure guard — no journal payload construction, hashing, diffing reads or extra statement budget (near-budget run payload and large inactive queue diffs stay legal). Targeted negatives for each are in `tests/prediction-p18-s2-journal-writers.mjs` §§8–11 and the consumer paging update in `tests/prediction-migration-control.mjs` §2. A second residual round (8 Dec 2026) narrowed the composed paths further: composed stage settle uses the observed-present `changes()` fence or the observed-absent `changes()=0` fence bound to the main activation observation (read failures fail closed while journaling); composed outbox admission chooses insert vs observed replay by the same actual-row guard in both modes; the closure guard pins the observed activation bit in all three streams; and long evidence fields are chunked across sibling events of one group (piece index/count, reassembled in journal order) so near-budget source payloads stay writable while active. See §13 of the S2 test.
