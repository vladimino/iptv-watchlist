# Predictions shadow backfill and incremental reconciliation (ADR 0245 node P8, offline preparation)

Status: **offline preparation, dormant.** [`src/prediction-shadow-backfill.js`](../../../src/prediction-shadow-backfill.js) is imported by nothing in the Worker, the runner, a route, a script or an MCP tool (the test proves it by import closure). It performs no production read or write and never enables, fences, retries or restores anything: the database handle, the apply writer and the ack ledger are injected by a caller that holds an owner GO. Nothing here authorizes a production operation; ENABLE is an L2 operation and the shadow write is an L3 operation, each under its own owner GO ([ADR 0245 decision 16](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), [migration-control contract](prediction-migration-control-contract.md), [cutover closure runbook](../../runbooks/prediction-cutover-closure.md)).

Offline proof: `tests/prediction-shadow-backfill.mjs` on the real schema of migrations 0064 and 0068. This is offline evidence, not production conformance.

## What this delivery contains and what it does not

| Part | In this delivery | Where it stands |
| --- | --- | --- |
| Readiness and the **verified snapshot token** (activation, baselines, counters, modes, identity read-set pin, source inventory pin) | yes | `enableReadiness`, `snapshotReadiness`, `snapshotToken`, `verifyToken`, `tokenProblems`, `deltaSince` |
| The exact **operation binding** (token, manifest digest, reviewed counts, scoped limits) and the two **owner GO envelopes** as data (ENABLE L2, bounded shadow write L3) | yes | `operationBinding`, `enableEnvelope`, `shadowWriteEnvelope`; never signed or run here (the owner GO names the binding digest; there is no signing mechanism) |
| **Journal consumption** with group validation and a persisted acknowledgement | yes (protocol, on an injected apply and ledger) | `groupsOfRows`, `headProblem`, `ackStatements`, `consumeJournal` |
| Legacy-holder **loader** (keyset inventory of pointers, lineage, fingerprints and referenced bodies, mapped to the P4 holder input) | **no** | gap G3 below |
| The **shadow writer** (a lease-free import of versions, generations, pointer, lineage, reconciliation, retry, recovery mapping) | **no** | gap G1 below |
| The persistent **ack ledger table** | **no** (proposed shape only) | gap G2 below |
| Dry-run **manifest and counts** over the real corpus | **no** (the P4 corpus dry run exists; it has no real loader to run on) | depends on G3 |

The three gaps are findings of this preparation, not deferrals of convenience: each needs a decision or a separate delivery before the L3 operation can be requested.

## Sequence of the operation

1. **Live preflight** (read-only, authorized): the control row, both markers, the three stream counters, the journal high-water. `enableReadiness` names every reason ENABLE is not ready (`old_writers_not_open`, `authority_marker_not_d1`, `journal_already_active`, `new_authority_already_committed`).
2. **ENABLE (L2, its own owner GO)** strictly **before** the first snapshot: `journal_active=1` with `activated_seq` and the baselines, then a read-back. The S2 writers are already instrumented and journal from the first batch after the flip; a batch prepared before ENABLE fails its observed-bit CAS and retries, so no writer drain and no fence are needed. The ENABLE envelope forbids snapshot, backfill, model and TMDB calls, flags, Tasks, Access, lease reset, automatic retry, fence and marker flip.
3. **Verified snapshot token** (`snapshotToken`): pass identity (`passIdOf`, derived from `activated_seq` and the baselines), baselines, counters, journal high-water, fence epoch, both authority modes, the **identity read-set pin** (`identityPinOf`, the same read-set P11 binds) and the **source inventory pin** (loader contract version and the digest of the inventory identity the loader was given), under one digest that `verifyToken` recomputes from the body (a forged or edited token never verifies). The source pin is an input: this module cannot verify what the loader read, and it makes a different inventory a different token. A snapshot is refused before ENABLE, on a fenced journal, after a new-authority commit, when a marker is not `d1` or when a counter is behind its baseline; a fence and reopen leaves the epoch moved, so an earlier token is stale (`tokenProblems`).
4. **Dry run** (P4 comparator and reconciler over the loader of G3): counts of inventoried versus recorded, fenced, unavailable, unproven and conflict classes, unaccounted zero, and the evidence-bound manifest digest. Reviewed before the L3 GO.
5. **Bounded shadow write (L3, its own owner GO)**, named by one **operation binding digest** over the verified token, the manifest digest of the reviewed dry run, the reviewed counts (`films`, `inventoried`, `recorded`, `unaccounted` which must be 0, `fenced`, `unavailable`) and the scoped limits (`pageLimit`, `maxPages`; optional `maxGroupRows` and `maxStatements`, which refuse and never split or cap silently). `operationBinding` refuses a forged token, a missing or malformed manifest digest, null counts, unaccounted entries and missing limits. One Film at a time through the guarded writer of G1; a refusal stops that Film and is reported, never skipped silently.
6. **Initial snapshot receipt, then incremental reconciliation.** The first acknowledgement is refused (`baseline_not_established`) without the digest of the completed initial snapshot receipt, which is stored with the ack row; later acknowledgements are incremental progress under the same row. The journal is replayed **from `activated_seq`**, not from the token's journal high-water: the snapshot read is not atomic with the journal, so any change between activation and the snapshot may or may not be in the snapshot, and an idempotent replay of that window covers it at the cost of the (short, bounded) window. The delta owed after the snapshot is `deltaSince(token, control)` by stream and journal rows. A second snapshot under the same activation (another source inventory or manifest) cannot resume the first one's acknowledgement (`binding_mismatch`); it needs its own owner decision.
7. **Interim parity (P9)** is a separate read-only report and is informational while the old authority writes; **P11** (fence and flip) is separate. This delivery opens neither.

## The consumption protocol (what `consumeJournal` guarantees)

| Property | Mechanism | Fixture |
| --- | --- | --- |
| Verified operation, no unpinned pass | `consumeJournal` requires an operation binding whose token and digest verify; a null, forged or swapped-manifest operation is refused before any read of the journal; the fresh control read must still match the token (`pass_identity_changed`, `fence_epoch_changed`, modes, baselines) | 1, 2, 4d |
| Binding on the ack | the ack row stores the binding digest and the initial snapshot receipt; another snapshot, source inventory or manifest cannot resume it (`binding_mismatch`) | 4d |
| Complete groups only | the **complete prefix groups** of a page are consumed at once and only an incomplete tail is re-read from the exact group cursor, so many small groups never accumulate across pages; a legal group larger than a page is read across pages and applied and acknowledged as one batch, never split | 4h |
| Group validation **before** apply and ack | each row is checked against the P18 producer contract (typed identity fields, exact evidence shape, event key recomputed from family, kind and evidence, content digest, marker digest and name); each group against its commit head (event count of the original ordinary events before piece reassembly, group digest, stream) and against **stream continuity** (the generation must be covered by `verifyCoverage`, which proves contiguous complete groups from the baseline). The first refused group stops the pass: the valid groups before it are applied and acknowledged, nothing of it or after it | 3, 4f |
| Chunk pieces | the piece indices of one logical event must be exactly `0..n-1` in journal order and agree on `n` and every other column, otherwise the group is refused | 3 |
| Ack atomic with the apply, guarded by the exact control row | the apply statements and the ack travel in one D1 batch whose first statement checks the exact control row of the token (activation, baselines, fence epoch, both modes, no new-authority commit); a fence and reopen between read and batch moves the epoch and refuses the batch with the apply rows | 4b, 4e |
| Compare-and-swap on the **full** previous ack | pass, sequence, commit id and binding must equal what this pass read; a first ack requires that no row exists; a stale writer, a replayed first ack and another binding change nothing | 4c |
| Uncertain ack receipt | a failed ack commit is never retried: the stored row is read back; equal to the new ack means it landed, equal to the previous one means it did not (the error is raised), anything else or an unreadable store is `ack_unknown` and stops the pass | 4j |
| Advance only after the ack | the checkpoint moves through the P18 `advance` after the ack committed; a crash leaves the stored ack as the truth and the next pass resumes from it (`resumePass`) | 4b |
| Reusable coverage | the module-stamped checkpoint of `verifyCoverage` is persisted with each ack and resumed from, so coverage is not recomputed from the baseline on every call; coverage steps at close are bounded and their progress is persisted | 4a |
| Honest closing status | `acknowledged_to_watermark` only when the ack equals the **fresh closing** journal high-water and coverage is complete and bound to that read; otherwise `holdpoint` (maxPages), `journal_moved` (a commit arrived after the last read), `coverage_problem`, `coverage_incomplete`, `refused`, `resource_limited` or `no_ack_yet`. `cutoverReady` is always `false` | 4a, 4g, 4h, 4i |
| Measured work | the report counts every statement read through the injected handle (control, coverage, heads, journal), the apply and ack statements, rows and evidence bytes read and the peak rows held; nothing is capped by a product number | 4a, 4h |

`apply(groups, ctx)` is injected and must be **idempotent by commit id** (a replay of an applied group is a no-op); the ack makes replays rare, idempotence makes them harmless. It receives only validated groups. Unknown receipt does not prove no side effect: read the target before deciding on a retry; the pass never retries by itself. Reference types (`ref` plus `contentSha256`) stay typed and unverified here: only the real loader can verify immutable body bytes.

## Gaps found by this preparation

### G1. The dormant P2 repository has no lease-free import path

`createFilmPredictionRepository` writes a version only through `commitVersion`, which requires the runner **lease** fence (`fence_required: lease`), a `generated_with` **basis**, and a lineage reason of the new-submit path. A shadow import of historical versions has no run and no lease, must not invent a `generated_with` basis ([B1, ADR 0245 decision 7](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md): the baseline is observed in P10, never `generated_with`), must set the pointer to the comparator's chosen version **together with** its bound generation, and must record the comparator's lineage reasons. The schema allows this (an import generation has no submit identity; `film_prediction_basis` is a separate table), so **no new schema is needed**, but a guarded **import writer** is.

Proposal: one small card extending the P2 repository with `importHistorical` — the migration-control guard only (`state='open'`, pinned activation bit), the owner and pointer guards unchanged, rows inserted once (exact replay reused, collision refused), no basis written, nothing deleted or renamed. It is offline, needs no owner production GO, and is a prerequisite of the L3 write.

### G2. The ack needs a persistent home, and the existing schema has none

The [contract](prediction-migration-control-contract.md) requires the ledger acknowledgement to be persisted atomically with the ledger rows. No existing table can hold it: the reconciliation, retry and version rows carry no pass identity or journal sequence, and a fake row inside an unrelated table would be a hidden second mechanism. The minimum is one tiny table (`PROPOSED_ACK_DDL`: `pass_id` primary key, `applied_seq`, `last_commit_id`, `token_digest`, `updated_at`; one row per pass, updated only by compare-and-swap).

Alternative considered (compute first): **no ack table; replay the journal from `activated_seq` on every resume**, relying on idempotent apply. It adds no persisted state, but each resume re-reads and re-applies the whole journal since ENABLE (cost grows with the window length, which has no upper bound before P11), and nothing proves how far an interrupted pass got, so exact coverage cannot be tied to an acknowledged high-water as the completion contract of P18 requires. The recommendation is the one-row table, retired with the journal (RETIRE, P12/P13).

Recommendation after independent review: a **durable small migration-owned checkpoint**, not replay from activation on every resume. It implements the already accepted P18 `LedgerAck` contract; it is not a second operational authority and it carries no domain fact.

Minimum schema proposal to decide between (no number, no apply):

| Aspect | Extend the migration-control row (`prediction_migration_control`) | Separate checkpoint row (`prediction_shadow_ack`, proposed) |
| --- | --- | --- |
| Ownership | the P18 control row, written today by ENABLE, fence and reopen under singleton triggers | the P8 pass only |
| Cardinality | one row for the whole migration | one row per pass (activation); a second snapshot under the same activation needs its own decision |
| Pass and manifest binding | would have to add binding and receipt columns to a row whose activation fields are frozen by trigger; every extension touches a one-way trigger set | `binding_digest` (token, manifest, reviewed counts, limits) and `baseline_receipt` are plain columns of the P8 row |
| Coverage checkpoint | a stamped JSON column on a safety-critical row | `coverage_json`, the stamped checkpoint of `verifyCoverage` |
| Compare-and-swap | shares the epoch-checked CAS of the closure transitions, so a shadow ack and a fence contend on one row | its own CAS on the previous full ack; the closure still refuses it through the exact control-row guard |
| Lifecycle and retirement | cannot be retired without touching the closure contract | dropped with the journal (RETIRE, P12/P13) |
| Cost | one more write on the row every closure transition reads | one single-row update per acknowledged page |

The separate row keeps the safety-critical control row untouched and its migration (retired later) independent; the extension saves one table at the price of widening a frozen, trigger-protected row. The proposal is the separate row. This is a Coordinator/owner decision: if the table is chosen it is delivered as its **own schema card** under the global schema delivery gate (the owner assigns the next number; none is reserved here, none is applied). The test creates the table itself from `PROPOSED_ACK_DDL` to prove the protocol; that is not a migration.

### Proposed atomic prerequisite cards (for the Coordinator; none registered here)

1. **G1** (offline, no schema): guarded `importHistorical` in the P2 repository, reusing the canonical validation, replay, owner and pointer guards, exact generation binding and comparator lineage; never a fabricated lease or `generated_with` basis; composable with the acknowledgement statements and the control-state mapping in one batch.
2. **G3** (offline, no production corpus read): the bounded legacy-holder loader over all authoritative source shapes with proven attribution, immutable body integrity, the existing P4 comparator and explicit unknowns.
3. **G2 schema** (after the decision above): migration, its own schema apply card, the owner assigning the number.

None is a new P8 acceptance gate, and none launches P9 or P11.

### G3. The legacy-holder loader does not exist yet

P4 reconciles holders that are already in the comparator input shape. Producing that shape from the legacy authority is its own piece of work: a **bounded keyset inventory** of `prediction_pointer`, `prediction_lineage` and `prediction_fingerprint` by historical key (a row per key, `key > after ORDER BY key LIMIT n`, never a scan of a collection document), the referenced immutable R2 bodies read by key with their digests, the proven attribution of each key to one `film.id`, the ADR 0035 compatibility verdict, and the separate raw source references. The legacy fingerprint row is **one row per key, overwritten in place**; earlier generations are recoverable only from the journal evidence (after ENABLE) or from retained bodies, and history before ENABLE is honestly unknown, not fabricated.

Proposal: a separate offline card with fixtures on real stored shapes. Its production reads are a separate authorization decision (a read of R2 bodies is a production read), not part of this PR.

### Control state

Retry or hold records live inside the queue document (one decode per pass, never per Film) and recovery revision and intents are keyed by historical key. `mapControlRecords` (P4) already maps them to `film.id`, collapses equal records of several spellings, and reports differing ones as ambiguous with every source and no timestamp winner. Applying that mapping is part of the G1 writer and the L3 operation; the journal families `retry_or_hold` and `recovery_intent` carry the later changes.

## Cost, limits and holdpoints

The protocol reads bounded journal pages (at most 500 rows) and issues the apply statements plus three ack statements per acknowledged page. Costs are measured and reported by the pass (`report`), not capped: the Paid-plan baseline of the repository applies, and a limit would be introduced only for a demonstrated allowance, runtime limit or correctness risk. Holdpoints: owner GO before ENABLE, read-back before the first snapshot, owner GO naming the token and manifest digests before any shadow write, stop on the first unexpected refusal class, resume from the ledger and never from a timestamp.

## Failure handling

Stop on any reason in the envelope (`pass_identity_changed`, `stale_coverage`, a refused guard other than an expected pointer move, `ledger_behind_checkpoint`, owner stop). The old authority keeps serving and no old writer or marker changes at any point. Recovery is **forward reconciliation** from the stored ack; there is no destructive rollback, no automatic retry, enable or restore, and any remediation of shadow rows is a separate owner decision. A code revert changes no data ([ADR 0162](../../adr/README.md)).

## Documentation impact

This page, the P8 section of the [cutover closure runbook](../../runbooks/prediction-cutover-closure.md), the [reference index](../README.md), and the dated [evidence](../../evidence/prediction/air-888-p8-offline-preparation-2026-12-09.md). Architecture diagrams are unchanged: no runtime topology, data flow, trust boundary or deployment changes in this delivery.
