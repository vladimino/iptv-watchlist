# Predictions cutover closure (ADR 0245, P18 contract; executed by P11)

**Not executable today.** It needs the schema (S1), the writer integration (S2) and the journal enabled and read back before the first P8 snapshot ([migration-control contract](../reference/data/prediction-migration-control-contract.md)). Executing any step is an L3 operation under the owner-approved P11 plan; this page authorizes none and nothing here was run against production. The earlier scan-based `catchUp` in [change capture](../reference/data/prediction-change-capture.md) is **historical only** and is not part of this procedure.

## Before anything: read the present state live

Schema version, the domain, aux and recovery markers, the control row and the journal high-water come from an authorized live read (`readControl` is one read-only batch), never from this page.

## P8: journal consumption and parity

1. After ENABLE, record `activated_seq` and the baselines; `startPass` derives the pass identity from them.
2. Backfill the shadow rows and the ledger by `film.id`; run `boundedParityPage` pages for initial parity (separate, resumable).
3. Consume the journal with `readJournalPage` (complete commit groups); the ledger applies the page and **durably** records `{passId, appliedSeq}`; only then `advance` the checkpoint with that acknowledgement. Verify coverage incrementally with `verifyCoverage` and keep its `verified` checkpoint. These passes are informational while the old authority is open.

## P11: closure (reversible until the first new-authority commit)

1. `fenceStatements()` (state `open`→`fenced`, new `fence_epoch`): every instrumented old writer now refuses inside its own batch; a late writer writes nothing.
2. Drain the journal to the high-water with durable ledger acknowledgements; `verifyCoverage` until `complete` with no problem; run final parity (`boundedParityPage`) over the material baseline, then baseline coverage (P10).
3. `completion(...)` with the acknowledgement, the coverage result, the final parity digest and the addressed Films. No token means no flip; fix the named reason.
4. The flip batch starts with `completionFence(token)`. A refusal means something moved: do not flip around it; `reopenStatements()` if parity cannot be restored (allowed only while `new_commits=0`), then restart from a new fence.
5. After the flip, the new authority's first commit runs `newAuthorityCommitStatements()`: from then the closure is irreversible and the ADR 0245 rollback boundary applies.

Unknown receipt does not prove no side effect: read the target before deciding on a retry.
