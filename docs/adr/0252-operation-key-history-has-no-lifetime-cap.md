# ADR 0252: Operation-key receipt history has no lifetime cap; callers keep retrying without terminal work from exhaustion, age or attempt count

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-09  
**Approval source:** not documented (Proposed; direction only). Product Owner direction on the AIR-826 card: [lifetime caps removed, autopilot](https://trello.com/c/wQLbejbF#comment-6b19799ab454379931120aed); Controller disposition of the [refined proposal](https://trello.com/c/wQLbejbF#comment-6b199063785f57808197735d). Neither is the ADR-specific acceptance that the [merge gate](../process/agent-workflow.md#adr-merge-gate) requires.  
**Related work:** [AIR-826](https://trello.com/c/wQLbejbF); [PR #1399](https://github.com/vladimino/iptv-watchlist/pull/1399) (false progress), [PR #1406](https://github.com/vladimino/iptv-watchlist/pull/1406) (stage diagnostics)  
**Supersedes:** None. Amends, once Accepted, the clauses listed in "Amendments to Accepted records".  
**Superseded by:** None

## Context

**Problem (read from code at `main` `ae1966ac`, and from the live D1 by read-only aggregate queries on 2026-12-09).**

- `OPERATION_KEY_HISTORY_CAP = 100` (`src/canonical-receipts.js`) refuses a reservation when the observed count is already 100 (`operation_key_history_exhausted`). `readOperationHistory` (`src/receipt-operation-key.js`) reads `LIMIT cap + 1` of **every** receipt of the key, abandoned ones included, and refuses a longer history whole (`operation_key_history_oversized`).
- An abandoned receipt (`superseded_by_retry`) is append-only and terminal. The protocol only **counts** it; nothing reads its content. Yet each failed attempt leaves one, so a key that is retried for long enough reaches the cap and every later attempt is refused. The caller turns that into `history_exhausted`: `letterboxd-lid-attach` answers it with `terminal: true`, and the Watchlist mapping (`watchlist-admission-unified.js`) records it as a `definite` outcome.
- Live D1: `rated_admission_retention` 9 keys, longest 100 (one key at the cap), at most 1 applied receipt per key; `catalog_enrichment` 1652 keys, longest 2, at most 2 applied per key. Receipts with a key: 294 abandoned, 1661 applied, 1 unknown. The stuck Watchlist pair is the one key at the cap.
- The guard that fences a reservation or a terminal outcome (`operationHistoryCondition`) already asserts `COUNT(*)`, `COUNT(applied)` and "no unresolved receipt" in SQL, not the loaded list. The cap is therefore not needed by the fence; it bounds only the **read**.

**Owner direction.** Lifetime caps are removed: the autopilot must not end an item from exhaustion, age, attempt count, a temporary error or an unknown outcome. The initial cause of the morning `film_person_unavailable` is a separate RCA (INCONCLUSIVE) and is not resolved by this record.

**Constraints that shape the design.**

- Receipts are never deleted (ADR 0119); no receipt may be deleted to make older code work.
- `src/catalog-enrichment-units.js` (`rollGeneration`) records `fingerprintOf(history.receipts)`: changing the meaning of `receipts` silently breaks the ADR 0219 rollover.
- `admitHeldFirst` releases its hold and `admitPair` reserves the same key again (ADR 0241 decision 7): two valid receipts on one key are normal for one healthy admission. A "one reservation per key per slot" rule is wrong and is not proposed.
- Applied history is walked newest-first and validated receipt by receipt (`reconcileOperationKey`). That is O(applied) in memory and D1 calls whenever every applied receipt is historical, even though the live maximum is 2. A fixture with 1000 rows is evidence, not a bound.

## Decision

### 1. No capacity contract on a key

The refusal at count >= 100, `operation_key_history_exhausted`, `operation_key_history_oversized` and `ctx.exhausted` are removed. No other number replaces them (no larger cap, no per-state cap, no artificial key, no new store). Receipt growth is bounded by decision 5, not by a stop.

### 2. One snapshot: complete fingerprint and the non-abandoned rows

`readOperationHistory` reads, in **one statement** (so the counts and the rows describe one snapshot), the per-state counts of the key and the rows whose state is not `abandoned`:

- `fingerprint = {count, applied, abandoned}` comes from the counts and covers **all** receipts. `count` is monotone because receipts are append-only; the reservation ordinal and the request id (`keyedRequestIdOf`) keep deriving from it unchanged.
- `receipts` becomes "the non-abandoned receipts" (at most one unresolved, by the partial unique index `canonical_write_receipt_operation_unresolved`, plus the applied ones). `fingerprintOf` over a filtered list is a defect; a static test forbids it, and `planHistory` takes its fingerprint and its abandoned count from the snapshot, not from the list.
- `operationHistoryCondition` and its verbatim copy in `src/personal-control.js` are unchanged; the guard consumers keep working on the same fingerprint.
- Shape compatibility: the result keeps `{origin, operationKey, receipts, fingerprint}`. Every reader of `receipts` or `fingerprintOf(...)` changes in the same delivery (inventory in decision 8).

### 3. Applied history: a bounded work path, by validator class

Walking every applied receipt is the remaining unbounded work, so the protocol stops doing it. Each caller of `runOperationKey` / `reconcileOperationKey` declares the **class** of its validator, from a closed set, and the protocol validates one representative per class instead of every receipt:

| Class | Meaning | Representatives | Callers (at `ae1966ac`) |
| --- | --- | --- | --- |
| `key` | the verdict does not depend on which receipt is asked | the newest applied receipt | rated candidates, lid attach and the older-attempt check of `letterboxd-admission-d1.js` (always `historical`), identity evidence (`settled` iff the evidence row exists) |
| `digest` | only a receipt with the caller's content digest can settle; every other digest is historical by definition | the newest applied receipt with that digest | Catalog Enrichment units |
| `target` | the verdict depends only on the receipt's current target after redirects (a validator may also require the caller's digest: then only receipts with that digest are candidates) | the newest applied receipt per distinct **current** target | Unified Film Admission (`settledValidator`), both validators of `letterboxd-admission-d1.js` (the lid-only one adds a digest condition) |

- Work is O(1) D1 calls per class plus O(distinct current targets) for `target`. A new distinct target needs a real identity correction or merge, not a retry, so retries do not grow it.
- A caller without a declared class is refused at registration. There is no default full walk, so no "first page forever" restart and no work budget that could starve progress. A test enumerates every caller of the two entry points.
- "Clear" is never concluded from a partial list: a class covers every applied receipt by construction. **Equivalence is a proof obligation of the implementation PR**: for each caller, a differential test compares the class result with the previous full walk over generated histories (all historical; settled at the tail; state moving; a large applied set; an unresolved receipt; identity corrections and redirects).
- Query cost: the count part is a covering-index range scan of `canonical_write_receipt_operation_history`; the row part uses the same index and fetches only non-abandoned rows. Index entries scanned grow **linearly** with the key's history, as the three `COUNT` subqueries of the guard already do. This is not O(1). The implementation PR must record actual rows read and latency at 100, 1,000 and 10,000 receipts before acceptance.

### 4. Reservation and fencing are unchanged

A reservation or a terminal outcome keeps asserting the observed fingerprint and "no unresolved" in its own batch; the loser writes nothing and replans. Terminal receipt state (`applied`, `abandoned`) remains a **fence**, never a statement about whether the item's work may continue.

### 5. A bounded logical retry contract (replaces any per-key or per-slot receipt cap)

- **A logical admission run** is the ordered hold on the key learned first, then the atomic paired reservation of both keys (ADR 0241 decision 7). A run may reserve the first key twice and the second key once. Internal replans are bounded by the existing `OPERATION_KEY_ROUNDS`.
- **One run per item per slot**, inside the slot and invocation budgets. A run that ends without durable progress closes the slot (`no_progress`, PR #1399). The acquired proof is kept and reused; nothing is refetched.
- **Across slots, retry is by time:** the backoff tiers of ADR 0207 decision 4b, **the last tier repeating**. There is no attempt count that ends an item.
- Consequence: receipts per item grow by a constant per slot in which the item is due, so growth is linear in elapsed time at the backoff cadence. That growth is accepted (decision 1) and is the reason reads must not depend on the total.

### 6. Callers: no terminal work from exhaustion, age or attempts (slice B)

For the shared Diary, Watchlist, rated-archive and lid-attach callers (every caller of `runOperationKey` is reviewed, not only the Watchlist):

- `history_exhausted` is never produced after slice A; the code stays in the closed vocabularies until a retirement step.
- The attempt cap of 6 (ADR 0207 decision 4b, `needs_owner_review`), any age bound, and `terminal: true` on exhaustion no longer end an item. `needs_owner_review` remains a **visibility label** on an item whose last tier keeps repeating, not a terminal state.
- Unknown outcomes and temporary errors stay non-terminal and visible. Business-semantic terminal reasons that rest on evidence (a proven conflict, a refuted ledger entry) are unchanged and are not "exhaustion".
- Entries already exhausted under the old rules are not blindly reset; the existing owner `requeue` stays. Recovery of the currently stuck pair is a separate owner-approved operation.

### 7. Rollover of ADR 0219 and the Unified Admission outcome

- After slice A the generation rollover of decisions 7/11 of ADR 0219 is unreachable for **new** exhaustion. The stored generation, the `<key>:g<k>` key identity, the mapping and its guards, and every old receipt stay as they are; no generation is reset or reused and no data is cleaned. `rollGeneration` takes `history.fingerprint` from the snapshot in the same change.
- Retiring the rollover code is a **separate** card, started only after the actual generations, in-flight jobs, dependent code and rollback are verified, and coordinated with Enrichment. Slices A and B do not wait for it.

### 8. Consumers inventoried (all change coherently, or A does not merge)

`catalog-enrichment-units.js` (`rollGeneration`, validator class `digest`); `letterboxd-rated-candidates.js` (`tmdbHistoryGuardNow`, class `key`); `letterboxd-admission-d1.js` (classes `key` and `target`, `history_exhausted` mappings); `letterboxd-lid-attach.js` (class `key`, `terminal` mapping); `film-admission-unified.js` (class `target`, `history_exhausted`, the stage diagnostics); `watchlist-admission-unified.js` and `letterboxd-rated-archive-unified.js` (`history_exhausted` pending mapping); `identity-evidence.js` (class `key`); `canonical-producer-run.js` and `canonical-producer-telemetry.js` (error codes); `personal-control.js` and `personal-guards.js` (the copied guard, unchanged); the tests `receipt-operation-key`, `watchlist-admission-unified`, `film-admission-unified` (section 12) and the Catalog Enrichment rollover tests.

### 9. Delivery, compatibility and rollback

- **A, then B, as sequential PRs** only because A alone preserves bounded logical progress (decision 5) and is deployable: after A an exhausted key proceeds as an ordinary key, and B only removes the remaining terminals.
- **No schema, marker, flag, backfill or store.** Each PR keeps `npm run test:all` and the exact-head CI.
- **Rollback is not harmless.** Once any key has more than 100 receipts, reverting the code reinstates `operation_key_history_oversized` for that key: reads and reservations fail closed and the item stays non-terminal and deferred. History is never rolled back and receipts are never deleted to satisfy old code. The recovery is a forward correction. Mixed versions during a deploy, and Workflow instances still running an older bundle, see the same fail-closed refusal for such a key; nothing is lost or written wrongly.
- **Acceptance** is natural: after deployment the stuck Watchlist pair advances, or returns a typed non-terminal reason, at its next scheduled slot, observed read-only. No forced sync, retry, reset, flag or upstream call.

### Offline regressions the implementation must carry

100/99 history in one fixture with an unknown receipt and the retained proof; histories above 100, 1,000 and 10,000; repeated tier exhaustion; fail, restart, lost reply and a concurrent stale writer; an already applied item; atomicity of the two-key reservation; a healthy item behind a failing one; no refetch and no charge; `no_progress` closing the slot; every applied class case of decision 3; and the differential test against the previous full walk.

## Alternatives considered

Only what the AIR-826 concept review discussed; none was benchmarked beyond the live aggregates above.

- **Raise the cap.** Not chosen: the same stop at a larger number, against the owner direction.
- **Generation rollover for every key** (the ADR 0219 mechanism). Not chosen: it needs a new key identity, loses fingerprint continuity and renames the admission keys.
- **Archive or compact abandoned receipts.** Not chosen: it deletes append-only history and adds state.
- **Chosen: counts plus the non-abandoned rows from one snapshot,** with bounded applied validation by class.

## Consequences

- A stuck key proceeds and the stop disappears; the cost is one more read shape and linear index scans.
- Abandoned receipts accumulate without bound. Their archival is a separate decision and is not made here.
- Every validator carries a declared class and a differential proof; a new caller must declare one.
- The ADR 0219 rollover becomes dead code until its own retirement.
- Reverting after a key exceeds 100 receipts fails closed, so a revert is not a rollback of the data model.

## Recovery and migration boundary

This record authorizes no production operation. Not decided here: the cause of the initial `film_person_unavailable` (separate RCA), recovery of the currently stuck pair (separate owner GO), receipt archival, and retirement of the rollover code. Accepting this record authorizes implementation of slices A and B within the agreed scope, not any production write.

## Evidence

- **Original decision:** not decided; direction at the Trello comments linked above.
- **Implementation:** none.
- **Dated verification:** read-only aggregate D1 queries and `EXPLAIN QUERY PLAN` on 2026-12-09 (counts above; both statements search `canonical_write_receipt_operation_history`).
- **Uncertainty:** the class equivalence of decision 3 is argued from the validators at `ae1966ac`, not proven; the read cost at 1,000 and 10,000 receipts is unmeasured; the growth rate of receipts per item is an estimate from the backoff tiers.

## Amendments to Accepted records (in effect only if this ADR is Accepted)

| Record | Clauses | Amendment |
| --- | --- | --- |
| [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) | decision 3 (reconcile-then-reserve steps 1 and 3), decision 4b (cap semantics, retention) | step 1 reads the complete fingerprint and the non-abandoned receipts, not every receipt; step 3 validates by class; the capacity contract is removed; the attempt cap, age bound and exhaustion no longer end an item |
| [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) | decision 7 | the hold-then-pair double reservation of one key is normal and bounded by decision 5 here; `history_exhausted` is no longer produced |
| [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) | decisions 7 and 11 | the rollover is unreachable for new exhaustion and kept for existing generations; retirement is a separate card |

## Follow-ups

- Slice A and slice B cards (Executor, after acceptance).
- A separate card for retiring the Catalog Enrichment rollover after dependency evidence.
- The initial `film_person_unavailable` RCA stays open on [AIR-826](https://trello.com/c/wQLbejbF).
