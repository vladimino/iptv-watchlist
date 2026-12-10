# Predictions cutover closure (ADR 0245, P18 contract; executed by P11)

**Not executable today.** It needs the schema (S1, applied and read back as the separate S1_APPLY operation), the writer integration (S2, delivered inertly by AIR-864 after that read-back: every legacy writer now carries the closure guard, commit head and events in its own batch and journals nothing while `journal_active=0`) and the journal enabled (ENABLE) before the first P8 snapshot ([migration-control contract](../reference/data/prediction-migration-control-contract.md)). Executing any step is an L3 operation under the owner-approved P11 plan; this page authorizes none and nothing here was run against production. The scan-based `catchUp` in [change capture](../reference/data/prediction-change-capture.md) is **historical only**.

## Before anything: read the present state live

Schema version, the domain, aux and recovery markers, the control row and the journal high-water come from an authorized live read (`readControl` is one read-only batch), never from this page.

## P8: journal consumption and parity

The operator protocol, the pinned snapshot token, the two separate owner envelopes (ENABLE L2, bounded shadow write L3) and the findings that must be closed before the L3 request are in the [shadow backfill reference](../reference/data/prediction-shadow-backfill.md); its module is dormant and this page authorizes nothing. The dormant legacy-holder loader (gap G3, [AIR-923](https://trello.com/c/3zG448wh)) produces the P4 input and the `source` pin of the snapshot token from injected handles; running it against the real D1 and R2 is a production read that needs its own owner authorization in [AIR-926](https://trello.com/c/5osYjpA7), and its typed stops are **stop reasons, never retried automatically or waived**: `pin_moved` (the source or the identity mapping differs from the pin at the opening), `loader_coverage_unproven` (`source_moved`, `count_drift`, `mapping_moved`, `attribution_incomplete` or `closing_read_failed` at the closing; movement is covered only by the P18 journal replay of G4, never by the loader), `loader_incomplete`, `comparison_pin_mismatch` and `resolver_mismatch` (the comparison context or the resolution differs from the pinned one; start a new pass), `resource_limited` (`page_row_budget`, `page_sql_budget`, `film_budget:*`), `read_failed`. A holdpoint (`max_pages`, `pass_byte_budget`) resumes only from the checkpoint the pass returned (verified digest, pin and limits), never from a remembered cursor. The auxiliary batch stage is the P18 stage family and is not inventoried by the loader (G4/P11 own its drain and preserve coverage).

Loader stop reasons to treat as a restart of the offline pass (not a retry loop): `comparison_moved` (the compatibility pin moved), `mapping_moved`, `queue_moved`, `control_byte_budget` and `journal_evidence_unavailable`; a Film with `occurrence_not_executable:*` is evidence-only and is never compared or adopted.


1. After ENABLE record `activated_seq` and the baselines; `startPass` derives the pass identity from them.
2. Backfill the shadow rows and the ledger by `film.id`; run `boundedParityPage` for initial parity (separate, resumable).
3. Consume the journal with `readJournalPage` (complete commit groups from a group boundary). P8 applies the page and durably persists `LedgerAck {passId, appliedSeq, lastCommitId}` with its ledger rows; only then `advance` with that acknowledgement. Verify coverage with `verifyCoverage`, keeping the module-stamped checkpoint. These passes are informational while the old authority is open.

## P11: closure, in the order of ADR 0245 decision 16

1. **Stop issuance and drain or preserve**: take the runner lease so no new work starts, let in-flight submits and the held stage settle or preserve them by evidence (never discarded).
2. **Bump the lease epoch and close the commit gate** with the existing mechanisms.
3. **Fence** with `fenceStatements(E)`, naming the epoch read just before (the statements of migration 0068 also move the domain and aux modes to `fenced` in the same batch, with the generations unchanged, which is what refuses already-running uninstrumented old code; the control row records the prior modes and `reopenStatements(E)` restores them).
4. Drain the journal to the high-water with persisted acknowledgements; `verifyCoverage` until `complete` with no problem; run final parity over the material baseline and stamp the result with `parityBinding(control)`; baseline coverage (P10).
5. `completion(...)` with the acknowledgement, the bound coverage, the bound final parity, the whole parity scope's Films and `identityScope`. No token means no flip; fix the named reason (`stale_coverage` and `stale_parity` mean something moved: redo from the fence read).
6. The flip batch starts with `completionFence(token)`. A refusal means something moved: do not flip around it; `reopenStatements(E)` with the epoch of that fence if parity cannot be restored (allowed only while `new_commits=0`), then restart from step 1.
7. After the flip the new authority's first commit runs `newAuthorityCommitStatements(E)` with the fence epoch it was prepared under: from then the closure is irreversible and the ADR 0245 rollback boundary applies.

Unknown receipt does not prove no side effect: read the target before deciding on a retry.
