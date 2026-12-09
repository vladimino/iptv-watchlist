# ADR 0252: Operation-key receipt history has no lifetime cap; callers keep retrying without terminal work from exhaustion, age or attempt count

**Status:** Accepted  
**Original decision date:** 2026-12-09 (Europe/Madrid). Selected option: the coherent A+B change set in AIR-826 (cap-free receipt history with bounded authority-first witnesses, repeated final-tier retries and autonomous fenced legacy recovery); rollover retirement remains separate.  
**Recorded at:** 2026-12-09  
**Approval source:** [Product Owner decision of 2026-12-09, recorded on PR #1417](https://github.com/vladimino/iptv-watchlist/pull/1417#issuecomment-7561616081): ADR 0252 Accepted on reviewed HEAD `23a7137a67bb505dfd12a11ae490bec81d8ef0dd` after the architectural PASS and exact-head CI success; the owner replied «принимаю, конечно» to the recommendation to accept it in its current form. The direction came earlier from the owner and the Controller on the [AIR-826 card](https://trello.com/c/wQLbejbF#comment-6b19799ab454379931120aed). The decision is not a production operation authorization.  
**Related work:** [AIR-826](https://trello.com/c/wQLbejbF); [PR #1399](https://github.com/vladimino/iptv-watchlist/pull/1399) (false progress), [PR #1406](https://github.com/vladimino/iptv-watchlist/pull/1406) (stage diagnostics); review of this record: [PR #1417](https://github.com/vladimino/iptv-watchlist/pull/1417)  
**Supersedes:** None. Amends, once Accepted, the clauses listed in "Amendments to Accepted records".  
**Superseded by:** None

## Context

**Problem (read from code at `main` `ae1966ac`, and from the live D1 by read-only aggregate queries on 2026-12-09).**

- `OPERATION_KEY_HISTORY_CAP = 100` (`src/canonical-receipts.js`) refuses a reservation when the observed count is already 100 (`operation_key_history_exhausted`). `readOperationHistory` (`src/receipt-operation-key.js`) reads `LIMIT cap + 1` of **every** receipt of the key, abandoned ones included, and refuses a longer history whole (`operation_key_history_oversized`).
- An abandoned receipt (`superseded_by_retry`) is append-only and terminal. The protocol only **counts** it; nothing reads its content. Yet each failed attempt leaves one, so a key that is retried for long enough reaches the cap and every later attempt is refused. The caller turns that into `history_exhausted`: `letterboxd-lid-attach` answers it with `terminal: true`, and the Watchlist mapping (`watchlist-admission-unified.js`) records it as a `definite` outcome.
- Live D1: `rated_admission_retention` 9 keys, longest 100 (one key at the cap), at most 1 applied receipt per key; `catalog_enrichment` 1652 keys, longest 2, at most 2 applied per key. Receipts with a key: 294 abandoned, 1661 applied, 1 unknown. The stuck Watchlist pair is the one key at the cap.
- The guard that fences a reservation or a terminal outcome (`operationHistoryCondition`) already asserts `COUNT(*)`, `COUNT(applied)` and "no unresolved receipt" in SQL, not the loaded list. The cap is therefore not needed by the fence; it bounds only the **read**.

**Owner direction.** Lifetime caps are removed: the autopilot must not end an item from exhaustion, age, attempt count, a temporary error or an unknown outcome; work that is already stuck recovers through the ordinary scheduled behaviour. The initial cause of the morning `film_person_unavailable` is a separate RCA (INCONCLUSIVE) and is not resolved by this record.

**Constraints that shape the design.**

- Receipts are never deleted (ADR 0119); no receipt may be deleted to make older code work.
- `src/catalog-enrichment-units.js` (`rollGeneration`) records `fingerprintOf(history.receipts)`: changing the meaning of `receipts` silently breaks the ADR 0219 rollover.
- `admitHeldFirst` releases its hold and `admitPair` reserves the same key again (ADR 0241 decision 7): two valid receipts on one key are normal for one healthy admission. A "one reservation per key per slot" rule is wrong and is not proposed.
- Applied history is walked newest-first and validated receipt by receipt (`reconcileOperationKey`). That is O(applied) in memory and D1 calls whenever every applied receipt is historical, even though the live maximum is 2. A fixture with 1000 rows is evidence, not a bound.

## Decision

One deployable change set inside AIR-826 (the receipt protocol, the callers and the recovery rule below are one fix; see decision 9).

### 1. No capacity contract on a key

The refusal at count >= 100, `operation_key_history_exhausted`, `operation_key_history_oversized` and `ctx.exhausted` are removed. No other number replaces them (no larger cap, no per-state cap, no artificial key, no new store). Receipt growth is bounded by decision 5, not by a stop.

### 2. One snapshot with a bounded result

`readOperationHistory` reads, in **one statement** (so counts and rows describe one snapshot), the per-state counts of the key and a **bounded** set of rows:

- `fingerprint = {count, applied, abandoned}` comes from the counts and covers **all** receipts, abandoned included. `count` is monotone (append-only), so the reservation ordinal and the request id (`keyedRequestIdOf`) derive from it unchanged.
- The rows are only: the unresolved receipt (at most one, by the partial unique index `canonical_write_receipt_operation_unresolved`) and the **applied witness** of decision 3 (at most one per witness query). The result never contains "all non-abandoned" or "all applied" rows: its size, the Worker memory and the D1 response are bounded. Abandoned rows are counted, never read.
- Counting stays linear index work (a covering-index range scan of `canonical_write_receipt_operation_history`), as the three `COUNT` subqueries of the guard already are. What must be bounded is the **transferred and materialized result and the number of D1 calls**, not the index entries scanned. The implementation records actual rows read and latency at 100, 1,000 and 10,000 receipts.
- `fingerprintOf` over a filtered list is a defect; a static test forbids it. `planHistory` takes its fingerprint and abandoned count from the snapshot.
- `operationHistoryCondition` and its verbatim copy in `src/personal-control.js` are unchanged: the fence stays the full-count assertion plus "no unresolved".

### 3. Applied validation: authority first, then one bounded witness query

The previous protocol validates every applied receipt newest-first. It is replaced, **without a validator framework or any new persistence**, by the order the verdicts already follow: read the **current authority** once through the caller's own indexed read; if it does not say "settled", every applied receipt is historical and **no applied row is read**; if it does, fetch the newest applied receipt that can witness it with one bounded query (`LIMIT 1`, `ORDER BY settled_at DESC, request_id`, the order of `planHistory`), by the filter the caller's current check implies. The witness identity is the one the old newest-first walk would have settled on, because each verdict below depends only on that filter. Error and unknown semantics are unchanged (a throwing check propagates; unresolved receipts are reconciled first).

Access path per caller (traced at `ae1966ac`; the implementation re-verifies each and proves it with a differential test against the previous full walk):

| Caller | Current authority (once) | Applied rows read |
| --- | --- | --- |
| Rated candidates (`tmdbHistoryGuardNow`), lid attach, the older-attempt check of `letterboxd-admission-d1.js` | none: the validator is always `historical` | none (counts and the unresolved row only) |
| Identity evidence | `readEvidence(evidenceKey)` | present: the newest applied receipt (`LIMIT 1`); absent: none |
| Unified Film Admission (`settledValidator`) and the two validators of `letterboxd-admission-d1.js` | the caller's plan (`planUnifiedAdmission`, `planAdmissionD1`, `planLidOnlyD1`): `present` with Film `F` | the newest applied receipt whose target is `F` or a Film that redirects to `F` within `REDIRECT_HOPS` (an indexed read of `film_redirect`; whether it needs an index on `to_film_id` is an implementation finding, not a new table); the lid-only validator also requires the caller's digest |
| Catalog Enrichment, credits and person units | the unit's own plan, which ignores the receipt id: `noop` | the newest applied receipt with the caller's digest (`LIMIT 1`) |
| Catalog Enrichment, film facts | `pieces.plan(receipt.requestId)` depends on the receipt id **only** through the stored localization-source rows, whose `request_id` marks a replay as a no-op | the receipts named by the stored source rows of this Film (primary-key lookups, at most one per source row), **plus always** the newest same-digest receipt; each is checked with the existing `plan(requestId)`. Digest equality alone is **not** claimed to be equivalent, and the named-source set alone is **not** assumed sufficient |

- Calls and rows are bounded by constants (and, for film facts, by the number of source rows of one Film); none grows with retries.
- **Redirects.** The old `currentTargetOf` resolved the target of every applied receipt and could refuse an invalid redirect path even when the validator ignored the target. The new path resolves only the redirect relation of the **current** `F`; an irrelevant historical receipt with a broken redirect can no longer fail the key. This is safe because such a receipt could not have settled anything, and failing a key for it is the kind of stuck state this record removes. A broken path that involves `F` itself still refuses, with the typed non-terminal error of today.
- A caller must state its access path in its own code; the registration test enumerates every caller of `runOperationKey` and `reconcileOperationKey`. There is no default full walk.
- **Acceptance obligations (implementation, not a new design).** Every witness query is scoped by origin, operation key, `state='applied'` and, where the caller's check implies it, the digest or target; it returns the newest eligible receipt. The fingerprint is taken from the same snapshot as the witness (one statement), or the attempt rechecks and replans when the fingerprint moved. Tests cover the request-dependent film-facts exceptions **and** the ordinary request-independent no-op **even when source rows exist**.
- If a caller genuinely needs incremental work, it must prove durable progress and invalidation under changed authority; no unbounded scan may restart from the first row each time. None of the callers above needs it.

### 4. Reservation and fencing are unchanged

A reservation or a terminal outcome keeps asserting the observed fingerprint and "no unresolved" in its own batch; the loser writes nothing and replans. Terminal **receipt** state (`applied`, `abandoned`) remains a fence, never a statement about whether the item's work may continue.

### 5. Logical attempts and a bounded retry contract

- **Reservations are ordered, not atomic.** An attempt reserves keys in ascending order, never holding a higher key while waiting on a lower one (ADR 0241 decision 7). What is atomic is the Film, claims and evidence commit together with the applied receipt tail. A healthy LID-first admission can reserve the first key twice (the hold, then the pair) and bounded replans (`OPERATION_KEY_ROUNDS`) can add more; this record promises **no exact receipt count** per admission.
- **A logical attempt** is one admission run of one item. It is identified by the existing durable state, not by a new counter: the item's own schedule (`nextAttemptAt` / `retryAt`) and ownership (the Sync epoch and the ledger/Diary entry), and one real check is charged at most once through the existing `check_id` (ADR 0207 decision 4b), so a continuation or restart neither refetches nor charges twice.
- **Positive future retry.** A non-terminal outcome either records a retry time strictly after the settlement clock (the rule of PR #1399) or leaves the item due at the next slot **without being re-selected in the same slot** unless a durable movement happened. There is no rigid per-slot reservation cap.
- **`no_progress` is aggregate.** It closes a slot only when the bounded pass over the due, eligible items moved nothing. A failing item never closes the slot while other eligible work remains: selection continues past it within the existing step and invocation budgets.
- Across slots retry is by time: the backoff tiers of ADR 0207 decision 4b, the last tier repeating. Receipt growth per item is therefore linear in elapsed time at the backoff cadence; it is accepted (decision 1) and is why reads must not depend on the total.

### 6. No terminal work from exhaustion, age or attempts, for every caller

For every caller of `runOperationKey` and the shared Diary, Watchlist, rated-archive and lid-attach paths, **in the same change set as A**:

- `history_exhausted` is no longer produced; its code stays in the closed vocabularies until a retirement step.
- The attempt cap of 6 and any age bound end nothing. `needs_owner_review` remains a **visibility label** on an item whose last tier keeps repeating.
- The places that exclude or terminalize at the cap are changed with it (verified at `ae1966ac`): the shared Diary selection (`claimDue`, the due list, the main check and the seeds in `letterboxd-diary-identity.js`; the due predicate and the `at_cap` answers in `personal-control.js`), the Watchlist settlement that writes `terminal` at `attempts >= MAX_ATTEMPTS` (`letterboxd-sync-admission.js`) and its due selection, the rated source cap (`SOURCE_ATTEMPT_CAP` in `letterboxd-rated-candidates.js`), and the reports that count the cap (`monitor.js`, `domain/letterboxd-check-report.js`).
- Unknown outcomes and temporary errors stay non-terminal and visible. A **business terminal** needs positive evidence (a proven conflict, a refuted ledger entry, an owner dismissal). A conflict that is temporary or repairable (for example a claim that is only untrusted or conflicting for now) is not terminal merely because its reason code says conflict; the implementation classifies each current reason from the actual list, and an unclassified new reason retries at the last tier rather than dismissing.

### 7. Rollover of ADR 0219 and the Unified Admission outcome

- After this change the generation rollover of decisions 7/11 of ADR 0219 is unreachable for **new** exhaustion. The stored generation, the `<key>:g<k>` key identity, the mapping and its guards, and every old receipt stay; no generation is reset or reused and no data is cleaned. `rollGeneration` takes `history.fingerprint` from the snapshot in the same change.
- Retiring the rollover code is a **separate** card, started only after the actual generations, in-flight jobs, dependent code and rollback are verified, and coordinated with Enrichment. It does not gate this fix.

### 8. Consumers (all change together, or the change does not merge)

`catalog-enrichment-units.js` (`rollGeneration`, the validator); `letterboxd-rated-candidates.js` (`tmdbHistoryGuardNow`, the source cap); `letterboxd-admission-d1.js`; `letterboxd-lid-attach.js` (`terminal` mapping); `film-admission-unified.js` (validator, `history_exhausted`, stage diagnostics); `watchlist-admission-unified.js` and `letterboxd-rated-archive-unified.js` (the `history_exhausted` mapping); `identity-evidence.js`; `letterboxd-sync-admission.js`, `letterboxd-diary-identity.js`, `personal-control.js`, `watchlist-d1.js` (selection and settlement of decision 6); `canonical-producer-run.js` and `canonical-producer-telemetry.js` (error codes); `personal-control.js` and `personal-guards.js` (the copied guard, unchanged); the tests of each.

### 9. One deployable change set, compatibility and rollback

- **One fix.** Removing the receipt cap (A) alone would let an item keep reaching the attempt-count terminal, and removing the attempt terminals (B) alone would still meet `history_exhausted`. Both, the due-selection and settlement changes of decision 6 and the recovery rule of decision 10 are therefore **one deployable change set in AIR-826**, delivered in one PR or an ordered chain that is deployed only as a whole. It is split into separate cards or deployments only if size really requires it, and then only if the first deployed part is proven unable to create a new exhaustion terminal.
- **No schema, marker, flag, backfill or store.**
- **Rollback is not harmless, and an old bundle is not harmless either.** Once any key has more than 100 receipts, reverting the code, or an older bundle that is still serving (including a running Workflow instance), refuses that key (`operation_key_history_oversized` or exhausted) and its callers may record the item as terminal or definite under the old rules. Nothing is lost or written wrongly, but the guarantee "never terminal" holds only for code that contains this change. The recovery is forward: the positive classification of decision 10 makes such an item eligible again. The change set proves the old-bundle interaction with a test that replays the old refusal. Receipts are never deleted to make old code work.
- **Natural acceptance** must show real cap-free progress: a new receipt on the key above 100 and an admitted, attached or present outcome, **or** a precisely attributable unrelated retry reason with the proof preserved. A generic `deferred` is not acceptance of this fix. The initial `film_person_unavailable` RCA stays inconclusive and separate.

### 10. Already stuck work recovers automatically

- **The pending pair** (the lid key at 100 receipts; the tmdb key at 99 receipts in total, one of them `unknown`) is already `pending`. After this change set is deployed the existing natural scheduler retries it with the retained proof and the original keys: no reset, no refetch, no special operation. A separate GO is required only for a **manual** production retry, reset or data repair, never for the ordinary scheduled behaviour of delivered code.
- **Old terminal items are classified positively, mutually exclusively, in this order of precedence** (the first matching class wins), for **each persisted caller**: the Watchlist ledger (`watchlist_admission_pending`), the shared Diary entries, and the rated candidates (`needs_review` after `SOURCE_ATTEMPT_CAP`):
  1. **Not reopened:** the item is superseded, resolved or removed, or its id is no longer on the Watchlist / the candidate is no longer present (the current source obligation is gone). Source membership is preserved, never recreated.
  2. **Owner or semantic terminal:** `owner_dismissed`, an owner-recorded decision, or a business terminal with positive evidence (a proven conflict, a refuted ledger entry, a rated `needs_review` whose recorded reason kind is evidence, not the source cap). It stays, whatever its attempts.
  3. **Age-only:** a Watchlist row in `terminal` whose last reason is `age_exceeded`, **irrespective of attempts and including below the cap**, while the id is still on the Watchlist (the legacy report already isolates these; the owner `requeue` keeps the same on-list condition).
  4. **Exhaustion-only:** a Watchlist row in `terminal`, a Diary entry whose class is not `settled`, or a rated `needs_review` written by the source cap, at or above the cap, whose last reason is in the known set written by the cap rather than by evidence (the legacy transport reasons, the charged `gone`/`definite` reasons, `history_exhausted`); the implementation names the exact reason and reason-kind lists from the code.
  5. **Unknown:** everything else (a reason outside the known sets and no stored class).
- **Fenced transition, then normal settlement.** An item of class 3 or 4 is reopened by one fenced write that moves it from `terminal` (or the over-cap Diary state) back to `pending` only if the observed `state`, `attempts` and `updated_at` still match, the Sync epoch fence holds and the current eligibility of class 1 still holds; the existing settlement (`settleAdmission ... WHERE state='pending'`) then runs unchanged. Attempts, proof, reason and audit are preserved, not reset. A concurrent owner dismissal, requeue or supersession makes the write match nothing, so the owner's decision stands. The reopening is done lazily, for the items the bounded selection actually picks, not as a bulk write.
- **Unknown items have a scheduled path, not only a report.** The normal step schedules **one reconciliation check** for an unknown item at the last-tier cadence through the ordinary check path; its typed outcome classifies the item (recovered like class 4, or a business terminal with the evidence recorded). The read-only owner report (`domain/letterboxd-check-report.js`) lists the unknown bucket for visibility, and a census before delivery sizes it. If a case genuinely needs a data repair, it is isolated with evidence and a separate authorization.
- **Fairness is a property of the selection, not of stored due times.** Stored retry times alone do not spread a large legacy backlog across slots. The bounded selection does: reopened items share the existing oldest-first queue and the per-step limit with healthy due items, and legacy candidates may not take every slot while healthy due items exist.
- There is **no blanket owner-requeue gate**; the existing `requeue` stays as an owner tool.

### Offline regressions the implementation must carry

a lid key with 100 receipts and a tmdb key with 99 receipts in total (one `unknown`) in one fixture, with the retained proof; histories above 100, 1,000 and 10,000; repeated tier exhaustion at attempts above 6 for Watchlist, Diary and rated candidates; the mutually exclusive classification of decision 10 (owner dismissal over attempts at the cap, `age_exceeded` below the cap with the id still on the list recovers and with the id gone does not, a superseded item is not reopened, an unknown item is reconciled by its scheduled check, a rated cap `needs_review` recovers and an evidence `needs_review` stays); the fenced terminal-to-pending transition losing to a concurrent owner dismissal, requeue or supersession; a legacy backlog far above the step limit that drains with bounded fair selection while healthy items are not starved; every access path of decision 3 against the previous full walk (all historical, settled at the tail, moving state, a large applied set, an unresolved receipt, identity corrections and redirects, a broken redirect of an irrelevant receipt); a legacy terminal row classified exhaustion-only, owner-dismissed and unknown; a healthy item behind a failing one and the slot not closing; restart, lost reply and a concurrent stale writer with no duplicate charge or refetch; the old-bundle refusal; `no_progress` closing the slot only when the pass moved nothing.

## Alternatives considered

Only what the AIR-826 concept review discussed; none was benchmarked beyond the live aggregates above.

- **Raise the cap.** Not chosen: the same stop at a larger number, against the owner direction.
- **Generation rollover for every key** (the ADR 0219 mechanism). Not chosen: it needs a new key identity, loses fingerprint continuity and renames the admission keys.
- **Archive or compact abandoned receipts.** Not chosen: it deletes append-only history and adds state.
- **Chosen: complete counts plus a bounded witness read from one snapshot,** with authority-first applied validation.

## Consequences

- A stuck key proceeds and the stop disappears; the cost is one more read shape and linear index scans.
- Abandoned receipts accumulate without bound. Their archival is a separate decision and is not made here.
- Every caller states its access path and carries a differential proof; a new caller must do the same.
- The ADR 0219 rollover becomes dead code until its own retirement.
- Reverting after a key exceeds 100 receipts fails closed, so a revert is not a rollback of the data model.

## Recovery and migration boundary

This record authorizes no production operation. Not decided here: the cause of the initial `film_person_unavailable` (separate RCA), a **manual** production retry, reset or data repair (separate owner GO; the ordinary scheduled retry of the stuck pair by delivered code needs none), receipt archival, and retirement of the rollover code. Accepting this record authorizes implementation of the change set within AIR-826 without another Implementation GO, but not any production write, manual retry, reset or data repair.

## Evidence

- **Original decision:** accepted by the Product Owner on 2026-12-09 ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/1417#issuecomment-7561616081)) on the reviewed head `23a7137a67bb505dfd12a11ae490bec81d8ef0dd` (design evidence; the design text is unchanged by the finalization commits); the earlier direction is at the Trello comments linked above.
- **Implementation:** none.
- **Dated verification:** read-only aggregate D1 queries and `EXPLAIN QUERY PLAN` on 2026-12-09 (counts above; both statements search `canonical_write_receipt_operation_history`).
- **Uncertainty:** the access paths of decision 3 are traced from the callers at `ae1966ac`, not proven by a differential test; the cost of `film_redirect` reads and of the counts at 1,000 and 10,000 receipts is unmeasured; the size of the unknown legacy bucket of decision 10 is not census-ed; the growth of receipts per item is an estimate from the backoff tiers.

## Amendments to Accepted records (accepted design only: the runtime described by the amended records is unchanged until the AIR-826 change set is delivered)

| Record | Clauses | Amendment |
| --- | --- | --- |
| [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) | decision 3 (reconcile-then-reserve steps 1 and 3), decision 4b (cap semantics, retention) | step 1 reads the complete fingerprint and a bounded witness set, not every receipt; step 3 validates authority first through one bounded witness query; the capacity contract is removed; the attempt cap, age bound and exhaustion no longer end an item, and already stuck items recover through the normal path |
| [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) | decision 7 | reservations stay ordered (not atomic); the commit and the applied tail stay atomic; a held-first admission may reserve the first key twice and replans may add attempts, with no promised count (decision 5 here); `history_exhausted` is no longer produced |
| [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) | decisions 7 and 11 | the rollover is unreachable for new exhaustion and kept for existing generations; retirement is a separate card |

## Follow-ups

- The implementation of the change set inside AIR-826 (Executor, after acceptance); no separate A/B cards unless delivery requires it.
- A separate card for retiring the Catalog Enrichment rollover after dependency evidence.
- The initial `film_person_unavailable` RCA stays open on [AIR-826](https://trello.com/c/wQLbejbF).
