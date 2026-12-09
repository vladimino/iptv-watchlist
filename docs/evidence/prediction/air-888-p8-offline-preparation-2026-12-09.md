# AIR-888: D1-native Predictions P8, offline preparation of shadow backfill and incremental reconciliation (9 Dec 2026)

Captured 9 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in over the real chain including migrations 0064 and 0068. No production read or write, no D1 or R2 mutation, no schema apply, no journal ENABLE, no snapshot, no backfill, no model, TMDB, sync or discovery call, no Task, flag, Access or lease reset. This is offline evidence of a dormant protocol, not production conformance, and it is **not** the P8 acceptance: the L3 operation, the dry-run manifest over the real corpus and the dated readback are not part of it.

## What was shown (`tests/prediction-shadow-backfill.mjs`)

| Obligation | Result |
| --- | --- |
| ENABLE before the first snapshot | `enableReadiness` is ready only on an open, inactive journal with both markers `d1` and no new-authority commit; `snapshotReadiness` refuses a journal that is not enabled, fenced, past a new-authority commit, with a non-`d1` marker or a counter behind its baseline |
| Pinned snapshot token | Pass identity, baselines, counters, journal high-water, fence epoch and modes under one digest; reproducible; a moved counter or journal gives another token; `deltaSince` counts the delta by stream and journal rows |
| Owner GO envelopes | ENABLE (L2) and the bounded shadow write (L3) are separate data objects; the L3 envelope refuses a missing token or manifest digest and names the stop conditions; both carry the forbidden list (model, TMDB, sync, flags, Tasks, Access, lease reset, automatic retry, fence, marker flip, journal disable, R2 write) |
| Complete groups, chunk pieces, digests | Pieces of a long field are reassembled in index order; a missing, duplicated, reordered or count-disagreeing piece, a tampered evidence row, a foreign commit marker and interleaved groups are refused; an unfinished tail is reported and not applied |
| Ack atomic with the apply | A failing apply statement rolls the acknowledgement back with it (no apply row, no ack); the next pass replays the same groups |
| Compare-and-swap on the previous ack | A second writer with a stale previous ack, and a replayed first ack, change nothing (apply rows included); no ack is writable under a fenced journal |
| Crash and resume | After an acknowledged page a later pass applies only what the journal holds beyond the stored ack |
| Stale pass, foreign ack | A token of another pass, an ack of another pass, an inactive journal, missing interfaces and a page limit out of range are refused before anything is applied |
| Missing group | A stream counter that moved without a commit group is reported by coverage (`counter_without_commit`), never complete |
| Holdpoint and resume | `maxPages` stops with `page_budget`; resume reaches the same rows and the same ack as one pass; a group of 7 events with a page of 2 rows is applied as one group |
| Dormant | No file outside the module and its test names it (apart from the test classification registry) |

Mutation spot checks (offline, reverted): removing the previous-ack compare-and-swap, the piece-order check, the evidence-digest check or the resume from the stored ack each fails the suite. The defensive `incomplete_group` check on an unfinished boundary tail is unreachable by construction (a boundary page ends on a commit marker) and is kept as an invariant assertion.

## Findings that block the L3 request (see the [reference](../../reference/data/prediction-shadow-backfill.md))

1. **G1:** the dormant P2 repository has no lease-free import path (`commitVersion` requires the runner lease and a `generated_with` basis). No new schema is needed; a guarded `importHistorical` writer is.
2. **G2:** no existing table can persist the P8 ack atomically with the ledger rows. Minimum: one tiny table (proposed shape in the module); alternative: replay from `activated_seq` on every resume. Coordinator/owner decision; if chosen it is its own schema card, no number reserved.
3. **G3:** the legacy-holder loader (bounded keyset inventory and body reads mapped to the P4 holder input) does not exist; its production reads need their own authorization.

## Limits and not claimed

- No dry-run counts exist for the real corpus; none are claimed. No cost estimate over production data is claimed.
- The shadow writer, the loader and the ack table are not delivered; the protocol is proven on an injected idempotent apply and a test-created ack table.
- ENABLE, the snapshot token of a real journal, P9 interim parity and P11 are untouched; the old authority and its writers are unchanged.
