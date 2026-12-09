# Predictions shadow backfill and incremental reconciliation (ADR 0245 node P8, offline preparation)

Status: **offline preparation, dormant.** [`src/prediction-shadow-backfill.js`](../../../src/prediction-shadow-backfill.js) is imported by nothing in the Worker, the runner, a route, a script or an MCP tool (the test proves it by import closure). It performs no production read or write and never enables, fences, retries or restores anything: the database handle, the apply writer and the ack ledger are injected by a caller that holds an owner GO. Nothing here authorizes a production operation; ENABLE is an L2 operation and the shadow write is an L3 operation, each under its own owner GO ([ADR 0245 decision 16](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), [migration-control contract](prediction-migration-control-contract.md), [cutover closure runbook](../../runbooks/prediction-cutover-closure.md)).

Offline proof: `tests/prediction-shadow-backfill.mjs` on the real schema of migrations 0064 and 0068. This is offline evidence, not production conformance.

## What this delivery contains and what it does not

| Part | In this delivery | Where it stands |
| --- | --- | --- |
| Readiness and the **pinned snapshot token** | yes | `enableReadiness`, `snapshotReadiness`, `snapshotToken`, `deltaSince` |
| The two **owner GO envelopes** as data (ENABLE L2, bounded shadow write L3) | yes | `enableEnvelope`, `shadowWriteEnvelope`; never signed or run here |
| **Journal consumption** with a persisted acknowledgement | yes (protocol, on an injected apply and ledger) | `groupsOfRows`, `ackStatements`, `consumeJournal` |
| Legacy-holder **loader** (keyset inventory of pointers, lineage, fingerprints and referenced bodies, mapped to the P4 holder input) | **no** | gap G3 below |
| The **shadow writer** (a lease-free import of versions, generations, pointer, lineage, reconciliation, retry, recovery mapping) | **no** | gap G1 below |
| The persistent **ack ledger table** | **no** (proposed shape only) | gap G2 below |
| Dry-run **manifest and counts** over the real corpus | **no** (the P4 corpus dry run exists; it has no real loader to run on) | depends on G3 |

The three gaps are findings of this preparation, not deferrals of convenience: each needs a decision or a separate delivery before the L3 operation can be requested.

## Sequence of the operation

1. **Live preflight** (read-only, authorized): the control row, both markers, the three stream counters, the journal high-water. `enableReadiness` names every reason ENABLE is not ready (`old_writers_not_open`, `authority_marker_not_d1`, `journal_already_active`, `new_authority_already_committed`).
2. **ENABLE (L2, its own owner GO)** strictly **before** the first snapshot: `journal_active=1` with `activated_seq` and the baselines, then a read-back. The S2 writers are already instrumented and journal from the first batch after the flip; a batch prepared before ENABLE fails its observed-bit CAS and retries, so no writer drain and no fence are needed. The ENABLE envelope forbids snapshot, backfill, model and TMDB calls, flags, Tasks, Access, lease reset, automatic retry, fence and marker flip.
3. **Pinned snapshot token** (`snapshotToken`): pass identity (`passIdOf`, derived from `activated_seq` and the baselines), baselines, counters, journal high-water, fence epoch and both authority modes, with one digest. A re-ENABLE changes the pass identity, so an old token can never certify a new journal. A snapshot is refused before ENABLE, on a fenced journal, after a new-authority commit, when a marker is not `d1` or when a counter is behind its baseline.
4. **Dry run** (P4 comparator and reconciler over the loader of G3): counts of inventoried versus recorded, fenced, unavailable, unproven and conflict classes, unaccounted zero, and the evidence-bound manifest digest. Reviewed before the L3 GO.
5. **Bounded shadow write (L3, its own owner GO)**, named by the token digest and the manifest digest (`shadowWriteEnvelope` refuses a missing digest). One Film at a time through the guarded writer of G1; a refusal stops that Film and is reported, never skipped silently.
6. **Incremental reconciliation** (`consumeJournal`): the journal since `activated_seq` is consumed as complete commit groups, applied, and acknowledged. The delta owed after the snapshot is `deltaSince(token, control)` by stream and journal rows.
7. **Interim parity (P9)** is a separate read-only report and is informational while the old authority writes; **P11** (fence and flip) is separate. This delivery opens neither.

## The consumption protocol (what `consumeJournal` guarantees)

| Property | Mechanism | Fixture |
| --- | --- | --- |
| Complete groups only | rows are accumulated across pages until a page ends on a commit marker; a group larger than a page is paged through and applied as one group; an unfinished tail is never applied | 3, 4f |
| Chunk pieces | the S2 producer splits a long field across sibling events (`<field>`, `<field>_piece`, `<field>_pieces`); the piece indices of one logical event must be exactly `0..n-1` in journal order, agree on `n` and on every other column, otherwise the group is `incomplete_group` and nothing is applied | 3 |
| Evidence integrity | the stored `evidence_digest` is recomputed from the row (or the `contentSha256` of a reference) and a mismatch refuses the group; the commit marker must name its own commit; interleaved groups are refused | 3 |
| Ack atomic with the apply | the apply statements and the acknowledgement travel in one D1 batch; a failing apply statement rolls the acknowledgement back with it, so the ack never runs ahead of the apply | 4b |
| Compare-and-swap on the previous ack | the ack statement checks the stored ack equals the one this pass read (and, for a first ack, that none exists); a second pass with a stale previous ack changes nothing, apply rows included | 4c |
| Advance only after the ack | the checkpoint moves through the P18 `advance` after `ledger.commit` succeeded; a crash leaves the stored ack as the truth and the next pass resumes from it (`resumePass`), applying only what the journal holds beyond it | 4b |
| Fenced or inactive journal | the ack statement also guards `state='open'` and `journal_active=1`; no shadow ack is writable under a fenced journal | 4c |
| Pass identity | a token of another pass, an ack of another pass, a journal that is not enabled, and a page limit out of range are refused before anything is applied | 4d |
| Coverage | the pass closes with `verifyCoverage`; a stream counter that moved without a commit group is reported (`counter_without_commit`), never read as complete | 4e |
| Holdpoint and resume | `maxPages` stops with `stopped: 'page_budget'`; resuming from the ledger reaches the same end state and ack as one pass | 4f |
| Bounded and measured | pages, groups, events, statements and rows read are reported; nothing is capped by a product number; the scan-based `catchUp` of change capture is not used | all |

`apply(groups, ctx)` is injected and must be **idempotent by commit id** (a replay of an applied group is a no-op); the ack makes replays rare, idempotence makes them harmless. Unknown receipt does not prove no side effect: read the target before deciding on a retry.

## Gaps found by this preparation

### G1. The dormant P2 repository has no lease-free import path

`createFilmPredictionRepository` writes a version only through `commitVersion`, which requires the runner **lease** fence (`fence_required: lease`), a `generated_with` **basis**, and a lineage reason of the new-submit path. A shadow import of historical versions has no run and no lease, must not invent a `generated_with` basis ([B1, ADR 0245 decision 7](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md): the baseline is observed in P10, never `generated_with`), must set the pointer to the comparator's chosen version **together with** its bound generation, and must record the comparator's lineage reasons. The schema allows this (an import generation has no submit identity; `film_prediction_basis` is a separate table), so **no new schema is needed**, but a guarded **import writer** is.

Proposal: one small card extending the P2 repository with `importHistorical` — the migration-control guard only (`state='open'`, pinned activation bit), the owner and pointer guards unchanged, rows inserted once (exact replay reused, collision refused), no basis written, nothing deleted or renamed. It is offline, needs no owner production GO, and is a prerequisite of the L3 write.

### G2. The ack needs a persistent home, and the existing schema has none

The [contract](prediction-migration-control-contract.md) requires the ledger acknowledgement to be persisted atomically with the ledger rows. No existing table can hold it: the reconciliation, retry and version rows carry no pass identity or journal sequence, and a fake row inside an unrelated table would be a hidden second mechanism. The minimum is one tiny table (`PROPOSED_ACK_DDL`: `pass_id` primary key, `applied_seq`, `last_commit_id`, `token_digest`, `updated_at`; one row per pass, updated only by compare-and-swap).

Alternative considered (compute first): **no ack table; replay the journal from `activated_seq` on every resume**, relying on idempotent apply. It adds no persisted state, but each resume re-reads and re-applies the whole journal since ENABLE (cost grows with the window length, which has no upper bound before P11), and nothing proves how far an interrupted pass got, so exact coverage cannot be tied to an acknowledged high-water as the completion contract of P18 requires. The recommendation is the one-row table, retired with the journal (RETIRE, P12/P13).

This is a Coordinator/owner decision: if the table is chosen it is delivered as its **own schema card** under the global schema delivery gate (the owner assigns the next number; none is reserved here, none is applied). The test creates the table itself from `PROPOSED_ACK_DDL` to prove the protocol; that is not a migration.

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
