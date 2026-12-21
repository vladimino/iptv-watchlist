# AIR-924: Predictions P8/G2, durable shadow acknowledgement carrier, offline preparation (10 Dec 2026)

Captured 10 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in over the real chain including migrations 0064, 0068 and the later numbered files present on `main` (533c1c9). No production read or write, no D1 or R2 mutation, no schema apply, no migration number taken, no journal ENABLE, no snapshot, no backfill, no model, TMDB, sync or discovery call, no Task, flag or Access change. The numbered delivery and the apply are separate, owner-gated steps and are **not** part of this evidence.

## What was delivered

- `migrations/staged/prediction-shadow-ack.sql`: unnumbered candidate. One STRICT `prediction_shadow_ack` row per activation (position, applied generation of each stream, single binding, typed baseline receipt, stamped coverage checkpoint) and five triggers: no delete, no replace, initial state (the live activation point and the control-row baselines), fixed identity, and a transition trigger (coverage-only, or an advance to the real commit marker with the stream counter equal to the commit generation and no counter above the live stream counter). No second table; the P18 control singleton, markers, journal, writers and flags are untouched.
- `src/prediction-shadow-backfill.js` (still dormant): the acknowledgement carries the applied vector; `ackStatements` enforces the same transition invariants and the exact pass identity (`ack_transition_invalid`); `consumeJournal` reads the row by pass id (`ledger.read(passId)`), proves the stored vector with bounded keyed checks on resume (`applied_vector_invalid`) and refuses to certify when the vector differs from the fresh closing counters (`applied_vector_mismatch`); `stateOf` includes the pass identity. The journal-derived aggregate remains only as the explicit diagnostic `appliedVectorAudit`.

Revised after the independent Controller review of head 8a7175e (P1.1 transition integrity, P1.2 vector verification, evidence and documentation follow-up).

## Measurement (`tests/prediction-shadow-backfill.mjs`, 6c)

Real 0068 schema, three streams, one event and one commit marker per commit; SQLite VM steps of the single statement. Three activation rows and a 453-byte stamped coverage checkpoint are present in the ledger.

| Variant | 300 commits | 1,200 | 4,800 | Plan |
| --- | --- | --- | --- | --- |
| Prefix aggregate (previous design), acknowledged to the high-water | 10,470 | 41,071 | 167,071 | `SEARCH prediction_change_journal USING INTEGER PRIMARY KEY (rowid<?)` over every row at or below the acknowledged sequence, plus a temp B-tree |
| Keyed per-stream lookup (three queries), acknowledgement fixed at commit 300 while the unacknowledged suffix grows | 108 | 12,708 | 63,108 | `SEARCH c USING INDEX sqlite_autoindex_prediction_change_commit_2 (stream=?)` with a correlated `SEARCH j USING INDEX prediction_change_journal_commit (commit_id=? AND rowid<?)`; walks down past the unacknowledged suffix |
| Full keyed ledger projection by `pass_id`, coverage included (chosen) | 20 | 20 | 20 | `SEARCH prediction_shadow_ack USING INDEX sqlite_autoindex_prediction_shadow_ack_1 (pass_id=?)` |

The resume additionally runs at most one keyed commit read (`resumeProof`). A measurement, not a threshold; no ceiling was introduced.

Payload of the changed compare-and-swap (UTF-8 bytes of the real statements plus parameters, same synthetic operation, a 453-byte coverage checkpoint in the update, measured before on commit 533c1c9 and after): initial acknowledgement 904 to 1,060 bytes (+156), update 1,790 to 2,064 bytes (+274). Statement count stays 3 for both batches, so `ACK_BATCH_STATEMENTS = 3` and the 1 and 2 rejected, 3 valid fixtures are unchanged; no guard changed the count.

## What was shown

| Obligation | Result |
| --- | --- |
| Carrier on a populated predecessor (6a) | Exactly one table, its autoindex and five triggers are added; every existing object definition and every existing row is byte-identical; no row inserted; `schema_contract` unchanged; integrity and foreign key checks clean; an instrumented commit and the dormant consumer still run |
| Initial acknowledgement (4c2, 6b) | A first row at another position, naming a commit, with a non-baseline counter, with coverage, or while the journal is inactive is refused by the builder and, when it is bypassed, by the carrier; the apply statements of the batch roll back with the refused first acknowledgement; a valid first acknowledgement lands atomically with its apply statements |
| Transition integrity (4c) | Builder: wrong pass identity, non-baseline or marker-bearing first ack, same-position counter or marker change, advance with unchanged counters, advance without a marker, a decreasing counter are all `ack_transition_invalid`. Carrier (real SQL, builder bypassed): same-position counter increase, cleared or changed marker, advance with unchanged counters, advance to a non-marker row, advance naming another commit, counter above the live stream counter, a stream counter that moved without a commit, position moved with no marker are all refused and the batch's apply statements are rolled back; a valid advance bound to the real marker and generation lands |
| Verification against independent evidence (6e) | With the transition trigger dropped to simulate a corrupt or bypassing writer: a counter above the live counter is refused on resume with no new group (`applied_vector_invalid`); a wrong in-range counter of the last commit's stream is refused by the keyed proof; a wrong in-range counter of another stream passes the proof but the closing status is `applied_vector_mismatch`, never `acknowledged_to_watermark`; a marker at the activation point is refused |
| Lost receipt and pass identity (6e) | A landed batch is recognized from the full persisted state including the vector and the pass; a row of a foreign pass with otherwise equal fields is not the landed batch (`ack_unknown`) |
| Keyed ledger read (4d) | The keyed read ignores a foreign activation row and lands its own (two rows coexist, the foreign one untouched); a ledger that ignores the pass id is caught (`foreign_ack`). The interface is specified and exercised here; G4 integration is not moved into this card |
| Resume across three streams (6d) | Ten interleaved commits resumed under a tiny page budget: after every pass the persisted vector equals the journal-derived vector at the acknowledged sequence, counters are monotone, every group is applied exactly once, the final vector equals the stream counters, and a further pass performs no journal-derived vector read |
| Dormant | Still imported by nothing but its test |

What the carrier proves is consistency of the stored position and vector with real journal facts and live counters. It does not prove the content of shadow rows: that is the trusted apply and validation contract of the module.

## Numbered-package preparation (after the owner assignment of 0075, 10 Dec 2026)

Status: **branch-only numbered preparation (historical section; the migration was applied on 14 Dec 2026, see the [apply evidence](../d1-migration/air-924-0075-apply-2026-12-14.md)).** Reviewed offline HEAD: 4e5f2cd (independent re-review PASS); preparation HEAD 7e62590 (independent PASS for preparation only; admission is blocked by the actual 0074 and the exact apply authorization). The owner assigned 0075 (0074 is Events, PR 1434, whose file is not on `main`); this is not an apply GO. Prepared branch-only: `scripts/prediction-shadow-ack-candidate.mjs` generates the numbered text from the staged carrier verbatim (guard v74, six predecessor objects present, six carrier objects absent, monotonic bump 74 to 75; carrier git blob pinned: the staged file differs from the reviewed head only in its header comment, which now states that the carrier reads the control row and that it enforces one row per supplied `pass_id` and marker existence, not the SHA-256 `passIdOf` or complete group validation); `tests/prediction-shadow-ack-candidate.mjs` proves determinism, pins and the guard and bump mechanics on the **real v73** chain with a parameterized number (a mechanics fixture, **not** the final-chain test); the [apply package runbook](../../runbooks/prediction-shadow-ack-0075-apply.md) records preconditions, readback and stop. Nothing was fabricated: there is no v74 predecessor, no v74 operator-window fingerprint file and no final file hash yet.

## Not shown, and not claimed

No numbered file, no number, no apply, no readback; the live predecessor chain and the other pending apply cards were **not** verified (no production access in this scope; the 0073 applied state in the registry is a documented history, not a live read). No P8 acceptance, no G1 or G3 progress, no backfill.

## Final-chain delivery (13 Dec 2026, offline, not applied)

The numbered Events 0074 file is on `main` (prepared, not applied), so the package is now proved on the real chain 0001..0074 with number 75. Level L0: local files and migrated sqlite stand-ins only; no production read or write, no apply, no ENABLE, no backfill.

- `migrations/0075_prediction_shadow_ack.sql`: generated from the pinned carrier, SHA-256 `1f19027b4f11da661b77202149daee2d3405eeda19129757562281fe3949bace`, git blob `15dc4062fb5da8fda14c3e2e539418a40023203e`; `tests/prediction-shadow-ack-candidate.mjs` proves the committed file equals the generated bytes and that guard and bump work on the real v74 predecessor (preservation, repeat refused, wrong, older, partial and P18-less predecessors refused).
- v74 window of the migration-window operator (`--window v74 --through 75 --start 74`) with its reference (`scripts/d1-migration-window-v74-reference.json`) and `tests/d1-migration-window-v74.mjs`: status, the one exact apply with readback on a populated v74 predecessor, and refusals including an active journal and a control row moved after the commit.
- Tests that built the full chain and installed the carrier themselves now take it from the chain (`tests/prediction-shadow-backfill.mjs`, `tests/film-prediction-import.mjs`); the populated-predecessor preservation test builds its predecessor at schema 74.

Not claimed: the apply, any live readback, the independent acceptance of the 0074 apply (a precondition of the 0075 apply), or any P8 acceptance.
