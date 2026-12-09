# AIR-888: D1-native Predictions P8, offline preparation of shadow backfill and incremental reconciliation (9 Dec 2026)

Captured 9 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in over the real chain including migrations 0064 and 0068. No production read or write, no D1 or R2 mutation, no schema apply, no journal ENABLE, no snapshot, no backfill, no model, TMDB, sync or discovery call, no Task, flag, Access or lease reset. This is offline evidence of a dormant protocol, not production conformance, and it is **not** the P8 acceptance: the L3 operation, the dry-run manifest over the real corpus and the dated readback are not part of it.

## What was shown (`tests/prediction-shadow-backfill.mjs`)

Revised after the independent review of the first head (3 blocking findings P1.1 to P1.3); the table is the proof of the revised protocol.

| Obligation | Result |
| --- | --- |
| Verified token | Activation, baselines, counters, modes, identity read-set pin and source inventory pin under one digest; `verifyToken` recomputes it from the body (a forged body, a forged digest and a missing token are refused); another source inventory or addressed identity is another token; a missing source pin is refused; a fence and reopen makes an earlier token stale (`fence_epoch_changed`) |
| Operation binding and envelopes | Token, manifest digest, reviewed counts and scoped limits under one binding digest; a forged token, a bad manifest digest, null or incomplete counts, unaccounted entries and missing or invalid limits are refused; manifest, counts and limits each change the digest; ENABLE (L2) and the shadow write (L3) are separate data objects with the forbidden list; no signing mechanism |
| Binding and baseline on the ack | No unpinned pass; a first ack without the initial snapshot receipt is refused; another snapshot, source inventory or manifest cannot resume the stored ack; a foreign pass row is never resumed from |
| Group validation before any ack | Per-row identity, evidence shape, event key and content digest, marker digest and name, piece sets, commit head (event count, group digest, stream) and stream continuity are checked before apply; tampered identity with an unchanged row digest, a valid-looking marker with a missing ordinary row, a bad group digest, a bad marker digest, a missing commit head and a missing generation each refuse that group while the valid groups before it are applied and acknowledged and nothing after it is |
| Ack atomic, guarded, compare-and-swapped | A failing apply statement rolls the ack back with it; the guard is the exact control row (a fence and reopen between read and batch refuses the batch and its apply rows); the full previous ack (pass, sequence, commit id, binding) is compared; a stale writer, a replayed first ack and another binding change nothing |
| Uncertain receipt | A batch that landed before the error is recognized by the read-back; one that did not is raised and not retried; an unreadable store stops the pass as `ack_unknown` |
| Bounded work | 30 small misaligned groups with a page of 3 rows hold at most one page at a time and consume more than 15 pages; a legal group larger than a page is applied and acknowledged as one batch; `maxGroupRows` and `maxStatements` refuse without applying or acknowledging; the report counts reads, apply and ack statements, rows, bytes and peak rows |
| Honest closing | `acknowledged_to_watermark` only against a fresh closing read with complete bound coverage; a commit arriving after the last read gives `journal_moved`; a counter without a commit gives `coverage_problem`; maxPages gives `holdpoint`, and holdpoint plus resume equals one pass; the stamped coverage checkpoint is persisted and resumed; `cutoverReady` is always false |
| Dormant | No file outside the module and its test names it (apart from the test classification registry) |

Mutation spot checks (offline, reverted): removing the event-key, group-digest, event-count, generation-verified, marker-digest, binding, exact-epoch guard, full-previous-ack, unaccounted-counts, baseline-receipt, journal-moved, statement-limit, prefix-consumption or read-back check each fails the suite.

## Findings that block the L3 request (see the [reference](../../reference/data/prediction-shadow-backfill.md))

1. **G1:** the dormant P2 repository has no lease-free import path (`commitVersion` requires the runner lease and a `generated_with` basis). No new schema is needed; a guarded `importHistorical` writer is.
2. **G2:** no existing table can persist the P8 ack atomically with the ledger rows. Minimum: one tiny table (proposed shape in the module); alternative: replay from `activated_seq` on every resume. Coordinator/owner decision; if chosen it is its own schema card, no number reserved.
3. **G3:** the legacy-holder loader (bounded keyset inventory and body reads mapped to the P4 holder input) does not exist; its production reads need their own authorization.

## Limits and not claimed

- No dry-run counts exist for the real corpus; none are claimed. No cost estimate over production data is claimed.
- The shadow writer, the loader and the ack table are not delivered; the protocol is proven on an injected idempotent apply and a test-created ack table.
- ENABLE, the snapshot token of a real journal, P9 interim parity and P11 are untouched; the old authority and its writers are unchanged.
