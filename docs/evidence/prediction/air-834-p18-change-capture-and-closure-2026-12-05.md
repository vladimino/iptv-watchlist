# AIR-834: D1-native Predictions P18, change capture and old-writer closure (offline, dormant)

Captured 5 Dec 2026 (UTC) on branch `claude/loving-tesla-g4pntk`, from `main` `0bf18e9`. Level **L0**: local files, a sqlite D1 stand-in at the real schema, an in-memory R2 and the real Worker code in a `vm`. No production read or write, no model, TMDB, sync or discovery call, no Task, flag, Access, lease or schedule change, no migration. [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) is Accepted and authorizes this implementation; it grants no production operation. AIR-748 Freeze and PR [#1222](https://github.com/vladimino/iptv-watchlist/pull/1222) are untouched. This is **offline evidence, not production conformance**.

## What was delivered

| Part | Where |
| --- | --- |
| Dormant mechanism: snapshot token, change enumeration since a token, closure readiness, final fence guard, writer and family inventory | `src/prediction-change-capture.js` (no importer; not in the Worker bundle) |
| Contract | [Predictions change capture and old-writer closure](../../reference/data/prediction-change-capture.md) |
| Procedure for P8 and P11 (not executable today) | [Predictions cutover closure runbook](../../runbooks/prediction-cutover-closure.md) |
| Proof on the real old-authority writers | `tests/prediction-change-capture.mjs` (core suite, registered in `scripts/test-classification.mjs`) |
| P0 matrix row 28 (Cutover) names the new test as an existing proof; the row stays `target` because P11 owns the rest | `tests/prediction-p0/matrix.mjs` |

## Inventory of the old authority (traced from `main`, line-independent)

- **Film facts** are written by exactly one call of each kind (`saveJSON(... 'predictions.json')`, `saveJSON(... 'fingerprint.json')`, both in `src/enrichment.js`, reached only from `batchSubmitItem` through `batchGuardedCommit` with the guarded environment). A source scan in the test pins this, so a new writer of these facts breaks the test.
- **Every guarded main-domain write** bumps `prediction_domain_authority.generation` by one in the same batch (`saveFingerprint`, `savePredictions`, `saveProfile`, `saveQueueDocument`, `saveRun`, `leaseStatements`). The counter says how many writes happened, not which Film changed.
- **Per-Film marker: none.** `prediction_pointer`, `prediction_fingerprint` and `prediction_lineage` have no change column or index on a timestamp. `savePredictions` deletes and reinserts a Film's pointer and lineage rows in one batch.
- **Retry or hold** records live inside the queue document (`queue.retries`), written by `retry_settle` and pruned by `queue_rebuild` through `writeQueue` with the plain environment, i.e. **without a commit guard**.
- **The `writes` column** of `prediction_domain_authority` is read by no old reader or writer as a refusal (`open` and `held` both write), and `mode` other than `d1` fails **reads and writes** closed with `prediction_domain_unavailable`.
- Existing counters used instead of new markers: `queue_generation`, `profile_generation`, `prediction_recovery_revision.revision`, `prediction_batch_stage_head.revision`, the lease token and epoch, the auxiliary generation, and manifest count and latest `created_at`.

## What the tests prove (all passing)

| Property | Result |
| --- | --- |
| Token cost independent of catalog size | one batch, 9 statements, equal for 8 and 60 Films; the submit-gate token is not copied |
| Real guarded submits (batch runner, three Films) | exactly those Films reported, each as `added` pointer and fingerprint; generation delta at least 6; `unexplainedChanges` false; interim pass `exact: false` |
| Idle pass (no write since the token) | `skipped: generation_unchanged`; 18 statements (two token reads); 0 rows compared; 0 ledger pages |
| Page size 1, 2, 3, 5, 200 with `maxPages: 1` and a cursor | identical changes, no key twice, an incomplete pass is never `exact` and names its cursor |
| Same-content new generation (real `saveMutable` fingerprint writer, same hash, new `generated_at`, twice) | one `changed` fingerprint, generation delta 2, `lowerBound` 1: the named gap G1 is reported, not hidden |
| Out-of-band delete (no generation step) | `removed` and `unexplainedChanges: true` |
| A real late submit while a pass is paused | the next full pass carries it; the union of interim passes plus one more is complete |
| Retry or hold | decoded once for two Films with retry records (`queue_decodes` 1), reported `added` per Film; only when `queue_generation` moved |
| Control markers | recovery revision and a staged row move their families (`compareTokens`) |
| Closure readiness | a live runner lease blocks; a staged row is reported with its digest and `drain_or_preserve`, never discarded; a released lease with no gate is ready |
| Stale owner refuses in its own batch | after the lease epoch moves, a real `batch/submit` answers `lease_lost` (409), rows and generation unchanged; `saveMutable` under a stale commit guard rejects with `prediction_domain_cas` and rolls back |
| Writers the epoch does not stop | an unguarded queue write after the final token lands and moves the generation, and `finalFenceGuard` then makes the flip batch refuse and write nothing; with an unmoved token the same batch commits |
| Existing markers cannot close selectively | `writes` `open` and `held` both still write; `mode` `r2` refuses reads |
| Closure order | the P0 trace passes; a shuffled, incomplete or flip-before-parity trace fails; the module's phases and catch-up set equal the P0 fixture's |

## Measured bounds (reported, not asserted as a ceiling)

One full pass over a table of 900 pointer rows (page size 200), from the test run: **7 range queries** (5 pointer pages, 1 fingerprint page, 1 lineage page), **910 rows read**, **900 rows compared exactly once**, **7 ledger pages**, **0 queue decodes**, 25 statements in total (7 pages plus two token reads of 9). The three page queries use the primary key (`SEARCH ... USING COVERING INDEX sqlite_autoindex_*`, asserted with `EXPLAIN QUERY PLAN`, no full scan). Cost per pass is rows read, linear in the table and independent of the number of changes; an idle pass costs two token reads. No statement cap was invented. These are stand-in counts, not D1 billing or latency.

## Gaps, recorded and not hidden

- **No new marker on an old writer is required** for the correctness of the cutover; none was added (ADR 0245 decision 16). The reference records why.
- **G1** fingerprint occurrences between two observations are a lower bound, not a count (one row per Film, overwritten in place).
- **G2** retry or hold writers have no commit guard: made impossible by the closure order and detected by `queue_generation` and the fence guard, not refused.
- **G3** selective closure (refuse writers, serve readers) is impossible with the existing markers; it would need a marker the old writers consult, as its own atomic card and an L2 schema apply. Not needed by this design; not created.
- **G4** a delta-proportional cost would need a per-row change column or journal on the old tables: also an old-writer change and a separate card; not needed unless the measured cost is judged unacceptable at P8.
- Not covered: any production read, the baseline coverage step (P10), version-and-generation parity (P4/P9), the lease takeover, drain execution, marker flip and reopening (P11, L3).

## Verification

Commands run on the final checkout are in the pull request body (`npm ci`, `npm run test:all`, `npm run build`) with the tested SHA. Documentation impact: this evidence, the reference, the runbook and their indexes. No Mermaid diagram changed, so no rendered diagram QA applies.

## Update 6 Dec 2026 (UTC): independent review, HOLD

The review of PR 1289 withdrew two conclusions of this record: that no marker on an old writer is needed, and that a lower bound for fingerprint occurrences is sufficient. G1-G3 are proven prerequisites. The rework adds the [migration-control contract](../../reference/data/prediction-migration-control-contract.md), the dormant consumer `src/prediction-migration-control.js` and `tests/prediction-migration-control.mjs` (L0, contract fixture, no production), and the explicit task split (S1, S1_APPLY, S2, P18, ENABLE, P11, RETIRE). P18 is **not** Done until the S1 and S2 contracts are delivered and verified against the contract; applying the schema (S1_APPLY) and enabling the journal (ENABLE) are separate owner-gated operations and prerequisites of P8, not of P18 Done.

Second review (6 Dec 2026): the first rework still proved only a counter-increment fixture. The contract now has typed immutable evidence, commit-level idempotency before the mutation, a reversible fence that becomes irreversible at the first new-authority commit, durable ledger acknowledgement, exact incremental coverage and a fence over exact facts; the test proves each, including equal-cardinality mutations and a concurrent Film merge. A writer that never moves its counter and carries no guard remains an S2 audit criterion, not proven here.

Third and fourth review (6 Dec 2026): reconstructible committed content, the full identity read-set (marker, competing claims, retirement ledger), bound coverage and parity, singleton no-replace, epoch-named transitions, one-way activation and paged recovery intents and cohorts (251 valid intents, no cap) are proven offline in `tests/prediction-migration-control.mjs`. The P8 ledger acknowledgement, the P11 parity result and the scope counts are trusted integration contracts, consumed and not verified here. A scope beyond one D1 batch needs a separately authorized quiescence of identity writers; no global revision is promised.
