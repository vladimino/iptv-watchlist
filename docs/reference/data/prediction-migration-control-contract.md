# Predictions migration-control contract: change journal and reversible legacy closure (ADR 0245 decision 16, node P18)

Status: **contract and dormant consumer; nothing is applied, enabled or activated.** Delivered by [AIR-834](https://trello.com/c/efleulCT) after three independent reviews of PR 1289. It supersedes the [change capture](prediction-change-capture.md) design, whose decision that no marker is needed was withdrawn; the old scan-based `catchUp` is **historical**, not an operative step. Offline proof: `tests/prediction-migration-control.mjs`, against `CONTRACT_DDL` in `src/prediction-migration-control.js` (a fixture, **not a migration**) on the real schema. This is offline evidence, not production conformance. It is a small explicit contract, not a general migration framework.

## The shared contract

| Object | Content | Rule |
| --- | --- | --- |
| `prediction_migration_control` (one row) | `state` `open`/`fenced`, `journal_active`, `activated_seq`, baselines of the three stream counters, `fence_epoch`, `new_commits` | Every instrumented old writer checks `state='open'` as the **first statement of its own batch** (CAS on `prediction_domain_cas`, `ok CHECK =1`); a missing row counts 0 and refuses; an absent schema fails the batch. Singleton protection: `BEFORE DELETE` refuses; **`BEFORE INSERT` refuses when a row exists** (this is what stops `INSERT OR REPLACE`, which fires the insert trigger but not the delete trigger while `recursive_triggers` is off); `fence_epoch` and `new_commits` are monotone; activation fields are frozen once active. |
| `prediction_change_commit` | `commit_id` PK, `stream`, `generation`, `group_digest`, `event_count`, UNIQUE `(stream, generation)` | Inserted **before** the source mutation in the same batch: a replayed or colliding commit aborts the batch before the source write can run twice. `classifyReplay`: equal group digest = equivalent replay; anything else = conflict, refused. |
| `prediction_change_journal` | `seq` (monotonic), `commit_id`, `family`, `event_key`, `kind`, `evidence_digest`, `evidence_json` | The events of the group and one closing `commit` marker, after the mutation, same batch: all or nothing. |

**Reconstructible evidence** (`EVENT_TYPES`). An event is not a pointer that "something changed". Each family names the occurrence fields and, where it has content, the **committed content itself**: either the full committed `row` (the actual columns, for a fingerprint `features_json`, `r2_key`, `content_sha256`, `generated_at`, `invalidated_at`; pointer and lineage rows likewise) or an immutable retained reference `ref` plus the actual `contentSha256` of the committed content. A hash of a small descriptor is refused. The first generation of a fingerprint is therefore recoverable after the single current row is overwritten in place (tested). The families cover fingerprint, pointer, lineage, retry or hold, recovery intent, stage, manifest, run record, source revision, outbox event, profile and deletion; the S2 inventory for run, source and outbox is an explicit per-path list of event or drain, and **aux coverage is never claimed from a counter alone**. History before activation is honestly unknown and not fabricated; uncommitted R2 sidecars are never journaled.

**Closure order and states.** The sequence is ADR 0245 §16's: (1) stop issuance and drain or preserve in-flight submits and the stage; (2) bump the lease epoch and close the commit gate; (3) `fence`. `fence` (`open`→`fenced`, `fence_epoch`+1) refuses every instrumented writer in its own batch. `reopen` (`fenced`→`open`, epoch+1) is allowed **only while `new_commits=0`**; the first new-authority commit makes the closure irreversible by trigger. **For already-running or fresh uninstrumented old code (S1 contract):** the same batch that fences also moves the domain, aux and recovery mode markers to a widened value the old code treats as unavailable (any non-`d1` mode already fails reads and writes closed there), and `reopen` restores them atomically; the widened `CHECK` values and these statements are S1's, this PR cannot exercise them on the current schema. **Safe-deploy order:** S1 is applied and read back **before** S2 deploys (a guard against an absent schema fails closed); an inert preactivation path is `journal_active=0`, where writers pass the guard and journal nothing.

## What the consumer proves, and what it only consumes

| Review finding | Answer | Test |
| --- | --- | --- |
| Committed evidence | content preserved at commit; commit idempotency before the mutation; conflicting replay refused; atomic group | 1 |
| Skipped pages, mid-group acknowledgements | a page records the cursor it started from; the cursor must be on a group boundary; `advance` requires `page.afterSeq` equal to the checkpoint cursor, so a valid end-ack cannot skip a group; an ack must end on a real commit marker named by `lastCommitId` | 2, 3 |
| The P8 ledger acknowledgement | **Interface, not verified here.** P8 persists `LedgerAck {passId, appliedSeq, lastCommitId}` atomically with its ledger rows; this module checks it against the journal facts it can read (same pass, the page it covers, the commit marker at `appliedSeq`, equality with the high-water at completion). It cannot verify that the ledger really persisted; that is P8's contract, proven there. The test uses a small persisted-ack fixture. | 3 |
| Coverage | exact incremental generation interval with group completeness; the checkpoint is **module-stamped** (a bare number cannot jump it) and the result is **bound** to the pass, counters, journal high-water and fence epoch; completion compares the binding to its closing read (`stale_coverage`) | 4 |
| Final parity | P11's result (`done`, digest) is consumed, not verified; it must carry `parityBinding(control)` taken at parity time (counters, journal high, epoch, identity read-set, cohorts, intents and stage digests), and completion refuses a changed binding (`stale_parity`), so a Film merge between parity and completion is not certified against the new facts. A drained journal alone is not final parity | 3, 7 |
| Identity fence | the whole existing read-set: the Film/Person authority marker, the addressed Films' rows, redirects, canonical revisions and claims, **competing claims on the same typed (scheme, value) held by any Film**, and the **retirement/restore ledger** of the movie ids they claim; absence is part of each value; plus active intents **and cohorts** by payload. An unaddressed Film's competing claim and a retirement change the fence without any prediction counter moving | 7 |
| Whole parity scope | the read-set is read in chunks of at most 200 Films (a D1 bound parameter, not a product cap); completion requires `identityScope.covered === total === the number of Films given`, so no subset is claimed as exact. **P11 integration seam:** P11 passes the whole parity scope, and the flip batch carries one fence group per chunk; if a scope exceeds one D1 batch the identity part moves to the authoritative Film/Person marker proof of card X1 (the marker generation covering every identity write), which this PR neither builds nor assumes | 7 |
| Reversible closure and bypasses | reversible fence, irreversible after the first new commit; `INSERT OR REPLACE`, `REPLACE`, `DELETE`, plain `INSERT`, a reset of the epoch and a change of activation are all refused | 5 |
| Bounded work | pages ≤500 rows, coverage a bounded indexed range per call, parity a two-sided bounded merge with an enforced page size, separate and fenced, never a per-tick sweep; `generationDelta` is not part of any proof | 2, 4, 8 |

## Limits stated plainly (not proven here)

- **A writer that never moves its counter and carries no guard** is invisible to coverage. This is S2's acceptance criterion: every old writer path (main submit and run, retry settle, queue rebuild, profile, aux, recovery) is instrumented and an audit test enumerates them from source.
- The Film/Person marker is covered here only as a read-set row; its real transitions need the cutover prerequisites, so the test models a moved marker with a token that saw another generation.
- The ledger acknowledgement, the final parity result and the identity scope counts are produced by P8 and P11 and consumed here.

## Delivery split (cards for the Coordinator)

| Card | Scope | Depends on | Gate |
| --- | --- | --- | --- |
| S1 | Inert schema: control row and singleton triggers, commit and journal tables, the mode widening for domain, aux and recovery markers, the atomic fence/reopen statements; apply-ready migration and contract tests | none | schema apply is a separate L2 operation |
| S2 | Inert writer integration: guard first, commit head before the mutation, content-preserving events last, every old writer path plus the run/source/outbox event-or-drain inventory | S1 | deploy only after S1 is applied and read back; inert while `journal_active=0` |
| P18 | This consumer; Done only after the S1 and S2 contracts are verified against this page | none (parallel) | dormant |
| ENABLE | Authorized journal enable with read-back **before the first P8 snapshot** | S1, S2 | separate L2 operation; a prerequisite of P8, not of P18 Done |
| P11 | Drain, epoch and gate, fence, final parity and flip | P18, ENABLE | L3 |
| RETIRE | Retire journal, control table and guards | P11 | P12/P13 after acceptance |

Rollback: before the irreversible boundary `reopen` restores the legacy authority with a new epoch; after it the ADR 0245 rollback boundary applies; a code rollback reverts no data.
