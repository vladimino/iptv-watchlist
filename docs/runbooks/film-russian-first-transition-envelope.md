# Film Russian-first policy transition: detailed design and operational envelope (option A)

**Status.** Design only (AIR-935 stage 3). Nothing here is executed or authorized: no policy switch, preflight, production read, sync, backfill, reconciliation, D1/R2 operation, lease reset, flag, Access or Task. Every production step below needs its own owner GO. The owner chose direction A (switch first, then bounded convergence) with conditions; that is a design direction, not an activation GO and not acceptance of a future ADR. Decision context: [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md) decision 2, the [concept brief section](film-localization-reconciliation.md#russian-first-policy-transition-air-935-stage-2-concept-brief-for-the-owner-not-authorized-not-run), the inert integration of [AIR-935 stage 2](../evidence/air-935-russian-first-integration-2026-12-16.md).

**Evidence labels.** *measured* = recorded production figure in a committed evidence file; *offline* = test fixture or code constant; *model* = arithmetic over measured/offline figures; *unknown* = not established, never read as zero.

## 1. What a transition changes

One constant (`ACTIVE_FILM_TITLE_POLICY` in [`src/film-title-policy.js`](../../src/film-title-policy.js)) selects the Film title policy. The switch changes, for a Film whose value-bound Russian evidence differs from the fixed-order winner, the effective localization title, the stored `film_dimension` projection and the derived `film_search_term` / `film_search_sort` rows. Readers derive displayed titles from authority at read time (correct immediately); matching and sorting read the stored index (correct only after the Film is converged). Owner and reviewed tiers, source rows, Event payloads and receipt pre-images are untouched: no irreversible data loss.

The affected cohort is the Films with a **value-bound** `ru` candidate whose value differs from what fixed order chooses. Cyrillic text alone is not evidence: legacy rows carry no language and never guess one ([test](../../tests/film-russian-first-integration.mjs), section "legacy evidence"). Cohort size is **unknown** until a read-only candidate census (section 7).

## 2. Writer and recovery inventory (actual main)

| Path | Policy behaviour at a switch | Gate / fence | Residual risk |
| --- | --- | --- | --- |
| Ordinary producer projection ([`planFilmLocalizationProjection`](../../src/film-localization-projection.js)) | resolves policy from `inputs.resolver`; known but not running = `superseded`, never executed; unknown = `localization_invalid` | marker generation, revision CAS, approved pins asserted in the same batch | an old-code invocation writes a consistent fixed-order unit for the Film it touches (delay, not corruption) |
| Reconcile commit ([`writeFilmLocalizationReconcile`](../../src/film-localization-reconciler.js)) and resume ([`resumeLocalizationReconcile`](../../src/film-localization-reconciler.js)) | policy taken from the **stored intent**, not compared with the running policy | marker generation (fresh at commit), revision CAS, intent pre-image, pins | an unsettled old-policy intent can commit after a switch (proved by test section 14) |
| Receipt retry ([`canonical-receipts.js`](../../src/canonical-receipts.js), `retry` transition) | re-reserves the receipt at the **current** marker generation | state machine | a generation bump does not kill a due receipt; resume after any transition is possible |
| Backfill operator ([`src/film-search-backfill.js`](../../src/film-search-backfill.js)) | always runs the active policy; checkpoint per `runId` in R2 under `film-search-backfill/air-877/` | `record` refuses a new intent for a Film with an unsettled prior intent | no cross-run enumeration; single-caller contract is cooperative (see section 6, duplicate intent) |
| AIR-664 repair ([`src/film-localization-repair.js`](../../src/film-localization-repair.js)) | fixed 16-Film cohort, run ids `air664-localization-repair-1` / `air664-localization-restore-1`, prefix `film-localization-repair/air-664/` | same exact-intent path | an unsettled intent of this run must be accounted too |
| Retirement ([`src/film-dimension-retirement.js`](../../src/film-dimension-retirement.js)) | writes legacy copy rows with a pre-image | its own guards | out of the policy path; included in the quiescence inventory |
| Workflows (Discovery, EPG, producer chain, enrichment) | an instance keeps the Worker version it was created on until its natural handover ([rollover runbook](discovery-workflow-rollover.md)) | marker, receipts | old-code writers may outlive a deploy; lifetime bound **unknown** |

**No production held/reopen operator exists.** [`transitionAuthority`](../../src/film-person-authority.js) has no caller outside its module and the tooling that moved the marker was retired ([baseline runbook](film-person-baseline.md)). A short `held` → deploy → drain → `open` sequence is therefore **not feasible on existing mechanisms**; it would need a new owner-only operator and an ADR, which is option B territory. Design A below does not depend on it. `held` stays an emergency stop only: it blocks every Film writer including the reconciler, and the catalog reader serves existing answers while it holds.

## 3. Proving "no late old-policy commit" without held

Three independent legs, all required before the switch and before a rollback:

1. **Intent disposition (existing mechanism + small read-only slice).** Every recorded intent of every known run (`air877-s4-backfill-1`, the AIR-664 apply and restore runs, any later run) is terminal: `applied`/`restored`, or definite `not_applied`. Evidence today: one backfill run, 13,573 intents, 13,571 applied + 2 definite `not_applied`, none resumable or unknown after the AIR-877 settlement ([measured](../evidence/architecture/air-877-s4-production-backfill-2026-12-12.md)). Unknown today: whether any other run prefix exists (R2 listing is not an operator). Slice S3b adds a read-only check over D1 receipts of operation `film_localization_reconcile` in `pending`/`failed`/`unknown` (non-terminal receipts always carry `next_attempt_at`, [migration 0019](../../migrations/0019_canonical_write_receipt.sql)) and a run-id inventory.
2. **Code guard (slice S3a, offline).** In commit and resume of a reconcile intent: stored-intent policy ≠ running policy ⇒ `superseded` (typed, writes nothing), exactly like the ordinary producer path. This makes a late old-policy commit impossible regardless of operator error, and is the only change to a writer. Forward and rollback intents of the other policy are then `superseded` by construction and must be re-recorded under the running policy.
3. **Old-code quiescence (preflight, read-only).** Deploy completion for the Worker; the status of each Workflow family via the existing read-only `dry_run` of `discovery_workflow_rollover` / `epg_workflow_rollover` and producer-chain status; zero old-version instance that can still write Films. A straggler after the switch leaves at most one consistent fixed-order unit per Film it touches (detected by the final walk), so the **final** verification walk starts only after quiescence is proved. Unknown: maximum lifetime of an old-version instance; the preflight measures it or the owner approves an explicit rollover (separate GO).

Order is enforced by the envelope, not by trust: if leg 1 or 3 is not proved, the switch does not start.

## 4. Size, cost and elapsed model

Measured inputs (AIR-877 production run, [evidence](../evidence/architecture/air-877-s4-production-backfill-2026-12-12.md)): `parity` 20.4–22.1 s per call, 162–192 D1 queries per Film page, 581 pages for 15,182 Films (≈26 Films per page); `apply_page` 12–14 Films per call at the start and 20–22 per call after the planning optimization (~21 s); `status` 104 queries per page of 25 intents; the whole apply spanned 2026-12-09 to 2026-12-12 under owner pacing, with lost replies, one settle failure and one concurrent duplicate intent. Offline: reconciler caps 50 examine / 25 write per call; 1,000 D1 queries per invocation. Film count: 15,522 ([AIR-950 preflight](../evidence/d1-migration/air-950-s9-preflight-2026-12-15.md)), growing.

Three cursor walks make a proof: Film walk (projection plus index), sort-index orphan walk and term-index orphan walk. Their sizes are **unknown** now (orphan walks covered 1,523 rows each at the AIR-877 baseline, before the backfill); a read-only `COUNT` is part of the preflight.

| Scenario | Cohort | Apply (model) | Verification (model) | Forward pure compute | Rollback reserve |
| --- | --- | --- | --- | --- | --- |
| Lower | cohort ≈ 0–few hundred | examine-only pages, 15.5k ÷ 26–50 ≈ 310–600 calls ≈ 1.8–3.5 h | one Film parity walk ≈ 600 calls ≈ 3.5 h + orphan walks (unknown) | ≈ 5.5–7 h | same again (re-derive under fixed order) |
| Upper | every Film changes | 15.5k ÷ 20–22 ≈ 700–780 calls ≈ 4.1–4.6 h; at the slow measured rate 12/call ≈ 1,300 calls ≈ 7.6 h | one walk ≈ 3.5 h, plus a repair pass for moved/uncertain Films (model: up to ~10% of Films, ≈ 1 h) | ≈ 8–12 h | same again |
| Calendar | | measured precedent: 3 days of owner-paced elapsed time for the S4 apply | | 1–3 days unless run continuously | |

These are model figures over measured rates, **not** a production measurement of this transition; contention with live writers, retries and catalog growth are not in them. They are why the envelope below is stated as thresholds measured at preflight, not as a promise.

## 5. Proposed window and stop rules (numbers are for the owner to approve; none is approved)

Window = switch deploy complete → `policyConverged` proved over the whole catalog; rollback, if needed, is inside the same bound.

- **Hard cap:** 24 h total divergence including any rollback; **forward budget 12 h**, **rollback reserve 12 h**. Planned (lower scenario): ≤ 8 h.
- **Start condition (preflight GO):** measured candidate cohort `N_c` and measured per-call rate give a bounded worst case `W_fwd ≤ 12 h` and `W_rb ≤ 12 h`; otherwise the switch does not start. No open-ended convergence.
- **Events:** T0 = merge of the one-constant switch commit and deploy confirmed; T1 = quiescence proved; T2 = last apply wave settled; T3 = full verification walk clean; T_end = T3. Rollback T_rb0 = decision, T_rb_end = clean verification under fixed order.
- **Progress / ETA:** after each wave: Films examined / cohort remaining, calls, observed Films per call, queries per page. ETA = remaining ÷ observed rate. At T0+6 h require ≥ 40% of cohort converged, at T0+12 h require converged, else rollback begins (the reserve is spent only on rollback).
- **Early abort:** a `pins_mismatch` that does not clear after one pin refresh, any `unknown`/in-flight receipt that `recover` cannot settle, a settle failure, two consecutive lost replies at the same cursor, throughput below half the planned rate, a straggler old-code write, any `projectionHeld`/`absent` growth, or a ReaderMismatch report. On abort: stop applying, account every intent, then roll back or forward-correct by decision.
- **Availability:** no `held`, so writers and readers stay up; the cost is the mismatch itself: a not-yet-converged Film may miss a Russian-title match, match a title it no longer displays, and sort by the old key. Search/detail titles are correct throughout. Not measured; the offline fixture shows the shapes.

## 6. End-to-end proof, forward and rollback

**Forward.** (1) Preflight pins (Film/Person generation, schema version, owner-review generation/writes). (2) Intent and receipt accounting: every recorded intent terminal, no due `pending/failed/unknown` receipt (S3b). (3) Switch commit. (4) Quiescence. (5) `apply_page` waves from the first Film, pins refreshed on `pins_mismatch`, each wave accounted. A lost reply is re-presented only after the previous call's maximum duration has elapsed **and** a `status` read shows no in-flight attempt; the AIR-877 run recorded a duplicate intent from a re-presentation that overlapped an unanswered call. (6) Final proof: contiguous Film, sort and term cursor walks from the first key to `reachedEnd`, identical compatible pins on every call, running policy id equal on every page, `policyConverged` (no difference, no projection staleness), no orphans, no unavailable, `held`/`absent` accounted by count. A resumed single page is never proof. (7) Receipt accounting walk to the end of every run prefix.

**Rollback.** Revert the constant, deploy, quiescence again, apply waves under fixed order, the same final proof. Rollback never needs exact restore: the policy is a deterministic function of preserved evidence, so forward correction always converges. Exact per-Film `restore` is offered only while the Film stands at the recorded post-revision with the recorded images; any later change forward-corrects. Intents recorded under the other policy are `superseded` by S3a and are re-recorded, never replayed.

**Interrupted or partial.** A wave that stops mid-page: recover → resume_intent per resumable intent, then the same cursor. A rollback during partial conversion is the same sequence; Films already converged under the candidate are re-derived under fixed order, the rest are already fixed-order.

**Offline proof burden (slices S3a–S3c).** Fixtures for: late old-policy commit refused; rollback after partial conversion; restart/lost reply/duplicate intent; old-version writer after switch detected by the final walk; the load model at the measured rates. Fixture examples use synthetic values and are labelled so: for the real film Heat (1995) the verified Russian title is «Схватка»; «Жара» in `tests/film-russian-first-integration.mjs` is a synthetic fixture value, not a localization.

## 7. Evidence gaps and the minimal separate permission requests (not executed)

1. **Candidate census** (cohort size, value-bound ru coverage): a read-only mode that runs the existing diagnose/parity under the candidate policy and reports counts only. Needs code (S3c) and then one read-only GO; the existing tool always runs the active policy by design.
2. **Orphan-walk sizes** (`COUNT` of `film_search_sort` / `film_search_term`): one read-only GO.
3. **Run-id inventory and non-terminal reconcile receipts:** S3b plus one read-only GO.
4. **Old-code lifetime / Workflow versions:** existing read-only `dry_run` of the rollover operators, GO per owner rules.

## 8. Atomic offline slices and dependencies

- **S3a** superseded-policy guard in reconcile commit/resume (+ tests, mutation test). No dependency.
- **S3b** read-only receipt/run-id disposition check (+ tests, runbook). Independent of S3a.
- **S3c** candidate-policy census mode (read-only) over the existing diagnose. After S3a for naming/gates.
- **S3d** operational runbook text for the envelope above, thresholds filled from the preflight evidence. After S3a–S3c.
- Then, each with its own GO: preflight measurements → review → switch commit (one constant) → waves → final proof → acceptance. ADR: **not required** while A uses only existing authority; required if the owner later wants a held operator or a stored policy epoch (B).

## 9. Unknowns that block any GO

Cohort size; candidate throughput under live contention; old-version Workflow lifetime; orphan-walk sizes; other run prefixes; deploy duration. The envelope refuses to start until each is replaced by a measurement, and returns to Concept Review with option B if a bound cannot be proved.
