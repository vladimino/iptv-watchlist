# Film Russian-first policy transition: delivery approach and operating envelope (option A)

**Status.** Option A selector: `ACTIVE_FILM_TITLE_POLICY` is `film_russian_first/v1`. The 20 December 2026 production census is recorded in [evidence](../evidence/air-935-russian-first-census-2026-12-20.md). Stored-row convergence writes and every other production write, lease reset, flag, Access and Task each need their own owner authorization. Main catalog search has no consumer constant ([AIR-940](https://trello.com/c/vNY1z8kR)). Context: [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md) decision 2, the [transition notes](film-localization-reconciliation.md#russian-first-policy-transition-air-935-option-a), the [inert integration](../evidence/air-935-russian-first-integration-2026-12-16.md).

**Evidence labels.** *measured* = a committed production figure; *offline* = test fixture or code constant; *scenario* = arithmetic over measured figures, not a guarantee; *unknown* = not established, never read as zero.

## 0. Owner decision that governs this page (16 December 2026)

The owner retains **option A**: one-constant switch of `ACTIVE_FILM_TITLE_POLICY` ([`src/film-title-policy.js`](../../src/film-title-policy.js)) followed by the existing bounded reconciliation. The owner explicitly accepts temporary execution of old Worker/Workflow versions during normal handover and the resulting **temporary policy/index divergence**. Not selected, and not to be built for this transition: a D1 policy control row or epoch, a new migration, a dual index, a held operator, a mandatory pre-switch zero-old-instance drain, a new ADR for those, or dedicated rollback machinery. The earlier no-late-commit criterion is superseded by this product decision. Forward convergence has priority. No numeric window is approved. Production activation, reads and writes stay separately authorized.

What the owner did **not** relax: an open-ended mismatch is not acceptable, and incomplete parity is never accepted silently. Acceptance requires **no known remaining old-policy divergence**.

## 1. What changes, and which Films

The switch changes, for a Film whose value-bound Russian evidence differs from the fixed-order winner, the effective localization title, the stored `film_dimension` projection (it carries the policy identity) and the derived `film_search_term` / `film_search_sort` rows. Readers derive displayed titles from authority at read time (correct immediately); matching and sorting read the stored index (correct once the Film is converged). Owner and reviewed tiers, source rows, Event payloads and receipt pre-images are untouched; no irreversible data loss.

Three populations differ and the census measures them separately: the **changed display-title cohort** (value-bound `ru` only; Cyrillic text without language evidence is never a signal), the **actual divergence** (stored projection or index unit differs from the unit the target policy derives, including already-stale rows and provenance/resolver-identity-only changes) and the **work** (projection, term and sort rows to rewrite). The write cohort is the actual divergence.

## 2. Delivery approach

1. **Offline slices first**, scoped to the demonstrated needs in section 6; no production effect.
2. **One-constant switch commit** (its own owner authorization): a normal merge and deployment. Old Worker and Workflow versions finish by natural handover; no forced rollover, no new Task.
3. **Convergence.** The S4 operator `film_search_backfill` was removed by [AIR-971](https://trello.com/c/z5CFPMnS) (owner decision 20 December 2026: not needed). Convergence of stored rows is by the ordinary writers and reads (units written by an old version are superseded on their next change); a catalog-wide wave would be a new, separately approved delivery.
4. **Late old-policy work is expected and accounted for.** A unit written by an old version after the switch is a consistent, correctable fixed-order unit (an old writer derives its own policy identity and the ordinary path treats a foreign known policy as `superseded`). It shows up in the final parity and is corrected by a **targeted correction** of the listed Films through the same reconciler, repeated until a full proof shows none left.
5. **Final proof** (section 5), then acceptance.

**Correctable unit vs data-integrity defect.** Correctable: a Film whose stored projection/index is a valid unit of a known policy that is not the running one. Integrity defect, which **stops the operation and escalates** (not corrected blindly): an unknown or forged resolver identity, a receipt/revision/image mismatch the recovery path cannot classify, an index orphan, a pin that moves in the middle of a proof, an intent that cannot be settled. Normal old-version coexistence is not an architectural blocker and not an integrity defect.

## 3. Safety that stays as it is

Writer fences (marker generation, revision CAS, approved pins asserted in the batch), receipts, the checkpoint and recovery are unchanged. Two obligations remain, both small and offline (slice S3a):

- **Foreign-policy intent:** commit and resume of a reconcile intent whose stored policy differs from the running policy is typed `superseded` and writes nothing (today they take the policy from the intent and do not compare: [`writeFilmLocalizationReconcile`](../../src/film-localization-reconciler.js), [`resumeLocalizationReconcile`](../../src/film-localization-reconciler.js)). A superseded intent is re-recorded under the running policy, never replayed.
- **Incompatible restore:** [`restoreLocalizationReconcile`](../../src/film-localization-reconciler.js) refuses (typed, nothing written, no receipt reserved) when the policy of the pre-image to be written is not the running policy, and refuses when that policy cannot be established. Read-only historical recovery (`recoverRestoreLocalization`, `status`) is unchanged; terminal receipts and checkpoint history are never rewritten. This refuses a new write; it is not blanket `superseded` handling of history.
- **Merge path (confirmed, S3a follow-up).** `mergeFilms` ([`canonical-mutations.js`](../../src/canonical-mutations.js)) moves the retired Film's localization row and automatic sources onto the survivor (or keeps the survivor's). When the index schema is present it also plans the search index unit in the SAME commit (`planFilmSearchMergeUnit`): owner proof, preserved names, removal of the retired Film's term and sort rows and replacement of the survivor's unit, derived from the merged authority under the running policy. The moved projection row is not re-derived, so it can carry a unit from another policy; that is correctable by the same reconciliation, not a separate repair. `tests/film-russian-first-integration.mjs` section 16 seeds real projection and index units for both Films and shows, under the fixed constant and under the actual flipped constant (the existing flipped-source fixture): the retired rows are removed, the survivor index is derived under the running policy, the accepted old-policy projection is the only divergence, and the existing apply wave brings `policyConverged` to true with no stale projection or index and no orphans. No merge-path code change is needed.

## 4. Practical work estimate and operating window

Measured inputs ([AIR-877 production evidence](../evidence/architecture/air-877-s4-production-backfill-2026-12-12.md); different walks and settings, not additive): apply 12–14 Films per call at the start and 20–22 after tuning (about 6 at the slowest settings); `parity` 20.4–22.1 s and 162–192 D1 queries per Film page; 1,000 D1 queries per invocation; reconciler caps 50 examine / 25 write; `status` 104 queries per page of 25 intents (543 pages for 13,573 intents). Film count 15,522 ([AIR-950](../evidence/d1-migration/air-950-s9-preflight-2026-12-15.md)), growing. The orphan walks group term rows by `film_id`: measure distinct ids and rows per film, not a raw count read as pages.

Scenario shape (not a guarantee): work ≈ examine all Films at the measured rate plus writes of the **measured** divergent cohort at the measured write rate, plus one full parity walk, plus receipt accounting of this run's intents. If the cohort is small the operation is dominated by the examine and verification walks; if every Film changes it is dominated by writes. The first measurement (the census, section 6) replaces the scenario with the actual cohort and work; the operating window is then proposed to the owner from that evidence.

**Operating window and progress criteria** (the number is proposed after measurement and is not approved): a stated attended operating model (the controller session, single caller, with its hours); progress reported per wave (Films examined, converged, remaining, rate, ETA); **stop criteria**: an integrity defect, an uncertain or unsettled intent that cannot be classified, a pin moving during a proof, a lost response without disposition, throughput so low that the ETA exceeds the proposed window, a failed cross-surface check. A stop escalates to the owner; it does not wait open-ended. There is no worst-case guarantee, no mandatory rollback reserve and no prebuilt revert.

**Contingency (documented option, not the plan):** revert the constant in a normal commit and forward-correct with the same operator under the previous policy. The restore refusal and the superseded-intent rule keep stale images and intents from being replayed either way.

## 5. Proof of convergence

**Aggregate verdict** over three contiguous cursor ledgers (Film, sort, term); `policyConverged` of a single resumed page is false by construction, so the proof is an aggregate: per ledger, contiguous pages (each `startedAfter` equals the previous `cursor`, the first from the empty cursor), no gap or duplicate, an end marker, `failure` null, schema present, the running policy id identical on every page, `rangeClean`, pins identical across the pages and unchanged inside each page; on Film pages `indexStale`, `projectionStale` and `unavailable` all 0, on orphan pages 0 orphans; `held` and `absent` reported as separate counts and matched to their expected disposition, never read as a match.

**Pins are not a catalogue snapshot.** A pin that moves between pages of a proof stops the walk and the walk restarts from the first key (apply waves may refresh pins on `pins_mismatch`, writes are not a proof).

**Late old-policy writes** are handled by repetition, not by exclusion: if the aggregate finds Films that diverge, they are corrected (targeted) and the **full walk is repeated** until one clean aggregate stands. Acceptance requires that clean aggregate and no known remaining old-policy divergence; a divergence that keeps reappearing is reported with its writer, not ignored.

**Receipt accounting:** one walk of every recorded intent of the run(s) used: `applied`/`restored` or definite `not_applied`; no `unknown`, in-flight, resumable or unavailable entry, and no non-terminal receipt, due or not. Read-only classification (`status`), durable settlement (`recover`) and mutation (`resume_intent`, `restore`, `apply_page`) stay distinct, each under its existing authorization.

**Lost response:** fail closed. A lost reply is not retried on a guessed maximum invocation duration, and an absent `status` entry does not prove that no invocation exists before intent creation (AIR-877 recorded a duplicate intent from an overlapping re-presentation; revision CAS protects one Film write, not single-caller execution). No overlapping re-presentation of the same cursor without a durable execution/disposition proof or a separately reviewed serialization mechanism; otherwise stop and escalate. The final accounting walk finds a later intent but cannot prove none will commit afterwards.

**Cross-surface verification (GET only after checking side effects):** search by the Russian title, sort position, the typed detail route, the aggregate page, Events and Ratings titles; negative cases: a Film outside the cohort unchanged, an owner-tier title unchanged, inferred or unverified `ru` unchanged, a held Film, a redirect, a Film without `ru`, a policy-mismatched restore refused.

## 6. Offline slices, scoped to demonstrated needs

- **S3a** foreign-policy intent guard in commit/resume, incompatible-restore refusal, merge-path confirmation (section 3), with tests in both directions including execution of the pre-change code path. No dependency.
- **S3c** read-only candidate census: `diagnoseFilmRussianFirstCensus` reuses the existing diagnose/parity walk, pins, counted meter and `readReconcilePlan`. Per Film it derives the current-policy unit and the candidate unit (`film_russian_first/v1`) and compares both with the stored projection/index. It reports counts and work distribution for the three populations of section 1, with distinct ids and rows per film for the term index. Counts and ids only, never values. The MCP tools are not extended and still run the active policy. After the selector switch those two policies coincide. The 20 December 2026 production census is [recorded](../evidence/air-935-russian-first-census-2026-12-20.md).
- **S3b is not a general inventory.** Known runs are checked with the existing per-run `status`/`recover`; a new read-only check is built only if a concrete gap is demonstrated (for example an unknown checkpoint prefix or a reconcile receipt without a checkpoint), and then as the smallest addition to the existing operator. No orchestration platform.
- **S3d** operational runbook text with thresholds from the measured census.

Routine implementation of the agreed scope under the accepted ADR 0243 and the owner decision above needs no separate implementation authorization. The production census is recorded. Deploy of the selector, stored-row convergence and every other write remain separately authorized, each with its bounded pages/cursors, expected output and stop rules stated in that request.

## 7. Unknowns

Candidate throughput under live contention; the attended operating model and the window the owner chooses for stored-row convergence; other checkpoint prefixes, if any. The 20 December 2026 census measured the three populations and the work.
