# AIR-886: D1-native Predictions P6, dormant runner and submit contract (offline evidence, 10 Dec 2026)

Captured 10 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in whose batch is one transaction. No production read or write, no D1 or R2 mutation, no schema apply or new migration number, no model, TMDB, sync or discovery call, no Task, flag, Access, lease reset, retry, backfill or cutover. The schema is the real migration chain (including 0064, 0068 and the auxiliary state families) with the prediction domain and auxiliary markers set to `d1` in a scratch copy.

Scope: node P6 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (decisions 7, 8, 10, 14 to 16), card [AIR-886](https://trello.com/c/vkjZoEgb), on [P2/AIR-882](https://trello.com/c/FzNjqCGH), [P3](https://trello.com/c/IHVtVOTJ) and [P5/AIR-885](https://trello.com/c/cvZ2CoQN) (PR 1411). Delivered **dormant**: `src/film-prediction-runner.js`; contract in [the runner reference](../../reference/data/film-prediction-runner.md); proof in `tests/film-prediction-runner.mjs` (core suite). The repository, the lease, control-row and marker guards, the held stage, the persisted manifest and the Event outbox are the REAL existing modules; the planner and the canonical input reader are injected exactly as the runner receives them (their own tests prove them).

## What was shown (card acceptance)

| Obligation | Result |
| --- | --- |
| Start: computed selection, pinned manifest | Dry run writes nothing (table snapshot equal); the manifest pins per film the batch input digest, the persisted material basis, the observed pointer and the fingerprint mode; `manifestHash` is deterministic; a not-ready or retired film is skipped with a typed reason and no retry attempt; an `unknown` selection ending selects nothing; an exhausted empty selection is `idle`; a replayed start answers the stored manifest and writes nothing |
| Lost response and replay | The film commit durable and the run record not: the repeat is observed by the repository as an exact replay (`already_current`), one version, one generation occurrence, no lineage row, the result recorded again; a run-level repeat writes nothing |
| Conflicting digest | A film the run committed, resubmitted with another digest, is `idempotency_collision` (`conflicting_digest`); a digest different from the pin and a film outside the manifest are caller errors; no write in any case |
| Stale owner, epoch, lease, gate, run | Expired lease, other epoch, other run, no lease: `lease_lost`; a moved submit gate: `gate_lost`; a terminal run: `run_finished`; a run recovered by a successor: `run_recovered`. Every late submit, hold and complete leaves the tables byte-identical. A lease lost **inside** the request (after the read check) is refused by the in-batch compare-and-set: no version, no pointer, the run record untouched, the remaining films `not_attempted` |
| Concurrent pointer and material change | A rival version committed after the pin: `pointer_moved`, the rival stays current; a film redirected after the pin: `stale_owner`; a neighbour in the same request still commits (per-film isolation). A material change before the commit-time re-read (batch digest or basis) is `stale_input`, an unstable read is `input_unavailable`; neither writes nor consumes a retry attempt. A change after the pin is recorded against the pinned basis (the version stores what the model saw) |
| Generation exactness | The version payload names its film, its run, the profile and the fingerprint hash of exactly the generation it is bound to; reuse mode binds to the existing occurrence (no new occurrence invented, the replaced version is lineage) |
| Atomic settlement, fault injection | One statement of the commit batch is broken at the stand-in: the version, pointer, fingerprint, generation, basis, retry row, staged row and stage head are all unchanged and the typed refusal is `unavailable`; the terminal transition and its Event outbox row are one batch |
| Held stage recovery | Held rows drain atomically with their commits and the stage head is exact; a stale held row is dropped by its exact triple; a row held by a dead run is re-pinned at the next start (valid kept, stale dropped) and drained by the next run, which issues the version under its own lease; a full stage is `stage_full` and nothing is staged |
| Failure before retry (`retryHeal`) | A validation failure is durable on the run before the retry exists; the retry grows by the legacy rule (1 h, then 2 h, capped at 6 h, never earlier than the stored time) and is written once per run; a failing retry write keeps `retryHeal: pending`, `complete` refuses, a still-failing recovery blocks the next start with nothing written, a working one heals it once, closes the previous run `partial` and admits one terminal Event |
| Single terminal Event | `complete` writes one `stop` outbox row per run in the same batch as the run record; a repeat writes nothing |
| No split observation, bounded cost | The inputs and pointers of a whole request are one batched read; the round trips of a submit are the same for a catalog of 10 and 300 films and a fixed number per film |
| No caller reachable | No file of `src/` or `scripts/` imports the module; it names no 0064 table, no R2 and no network; under an auxiliary marker that is not `d1` every entry refuses typed and writes nothing |

## Limits stated plainly

Not proven here and not claimed: any production behaviour, the lease writer's issuing call, the owner facts X1 to X4 (the planner's providers), the ADR 0035 verdict behind fingerprint reuse (a seam), P8 re-key, the marker and cutover (P11) and reader integration (P17e). The sqlite stand-in proves atomicity and compare-and-set semantics, not D1 latency or contention. The canonical input reader is exercised through its recorded shape; its own proof is `tests/prediction-model-input.mjs`.

## Update after the Controller review of head 2558f4a

The review found four defects (run lifecycle fence/recovery, idempotency and retryHeal, P5/P3 composition, validation regression). The runner was reworked (contract 2): the manifest is written before the run and the predecessor is derived and closed under the successor lease with the outbox row; every Film commit carries an in-batch `runOpen` guard; item receipts carry the exact content digest and `generatedAt`; every failure is healed and pinned by a pointer compare-and-set; selection is re-read before the manifest (`selection_moved`); reuse is proven against the stored generation via an injected verdict; validation uses the legacy contracts. `tests/film-prediction-runner.mjs` was rewritten against the real chain, the real P5 planner and the legacy validators loaded from `src/enrichment.js`. `writeManifest` gained an opt-out of the run-row requirement (`runRow:false`) used only by this runner.

### Second review round (HOLD on cb091fc)

Addressed: receipts reconciled from durable versions before every terminal Event with an in-batch count guard (tests: lost receipt then complete, lost-receipt replay kind, a commit landing between the reconcile read and the close); run-open guard on hold and stage drops (a complete racing a hold leaves no stage work); mandatory composable marker seam (`cutover.guard`) on every write (tests: closed guard writes nothing, for start, submit and hold); adoption and replay verify the invocation pins; exact failure identity, malformed caller claim refused, failures recorded only after live freshness checks, exact retry-row observation (racing retry writer); hold then failure then `useHeld`; reuse restricted to the authorized occurrence with stored prompt version and pinned confidence assessment; transferable rows bound to their exact triple; `confidenceAssessment` stored from the legacy assessor.

Not covered here and stated plainly: the composition test with the real P3 reader and the real ADR 0035 compatibility rule (the reader and the verdict are injected and the fixtures synthesize ready records), the P11 marker SQL, and a measured per-Film statement/row/byte cost table beyond the fixed round-trip bound asserted earlier.

Reproduce: `node tests/film-prediction-runner.mjs`.

### Third review round (HOLD on 16e68a8)

- Run election is create-only (manifest-hash pin plus observed predecessor, `electPre` opt-in in `saveRun`; the `saveMutable` `handled` result is checked).
- Settlement is intent → commit → receipt under a run-revision CAS, so a success and a failure of one Film are mutually exclusive; reconcile verifies intents by primary-key reads (`readVersionPairs`, no `run_id` scan) and recovers the exact submitted identity from the intent.
- Retry CAS covers the full relied-on row; an unreadable pointer stays pending.
- `start` pins size, trigger, invocation, recovery revision and provider revision.
- Tests: `tests/film-prediction-runner.mjs` covers the two real interleavings (complete between intent and commit; complete after commit before receipt), exact terminal replay, and no receipt from a bare run id.
- Not covered: a growing-history row-count measurement, a per-Film statement/UTF-8 cost table, and a real P3 + ADR 0035 composition test remain open and are stated as such.

### Fourth review round (HOLD on 7e97643)

- P1.1c/P1.2c: an existing intent is never overwritten (identical retry at a later time is promoted from the original intent or refused in flight); each Film commit fences its exact intent in the same batch (`runOpen.intent`); an unknown commit outcome retains the intent; reconcile requires the version row to carry the run id. Tests: identical submissions at distinct times interleaved at the commit boundary; a commit that landed and lost its response (replay, complete, one Event, no failure/retry row); a commit without its intent refused.
- Still open: P1.3c (typed observation seam with real P5/P3 and ADR 0035 pins), P1.4c (cost table/evidence), successor-recovery variant of the lost-response test, post-manifest marker-close and competing-start tests.
