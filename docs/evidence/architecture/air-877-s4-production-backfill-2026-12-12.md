# AIR-877 S4: production index backfill and complete parity (sanitized evidence)

Date: 2026-12-12 (operated 2026-12-09 to 2026-12-12). Card: [AIR-877](https://trello.com/c/2VbBwzmE). Run id `air877-s4-backfill-1`.
Operator: the owner-only `film_search_backfill` MCP tool under the existing owner GO and the sole-executor confirmation on the card.
Sanitized: counts, ranges and pins only. No intent body, title value or R2 key is recorded here.

## Scope and what was not touched

Stage 2 of the [operator package](air-877-s4-operator-package-2026-12-07.md) (apply pages, then a complete parity walk) over the
derived Film search index (`film_search_term`, `film_search_sort`). No direct SQL or R2 write, no reader activation, no Scheduled
Task, schema, flag or Access change, no bulk restore and no checkpoint cleanup. Reader activation stays a separate gate. The
round-trip optimization used for the walk shipped separately (see [stage 2 read/plan evidence](air-877-s4-stage2-read-plan-roundtrips-2026-12-09.md)).

## Authority pins (identical on every call)

Film/Person state `open`, generation 2, schema version 73, baseline `verified`; owner review `d1`, writes `open`, generation 1.
No `pins_mismatch` was ever returned by an apply page or a parity page.

## Baseline (before apply)

Full parity walk (581 logged pages in the local ledger, page numbers 1 to 581; an earlier handoff quoted 582 and that one-page difference is not reconciled): 15,182 Films examined; 1,310 index-exact, 13,872 stale (missing index units). Held 0, absent 0, orphans 0; the sort
and term orphan walks covered 1,523 rows each at that time (0 orphans).

## Apply

Bounded `apply_page` calls (the exact count is not reconstructed in this document and is unknown here) with `writeCap` 3 to 25 and `limit` 12 to 50, each within the 1,000-query meter (191 to 211 D1
queries per page at the tuned settings; about 320 on the slowest settings). The last page answered `ok:true, hasMore:false` at
cursor `film:zu4c`. Throughput was dominated by the per-write fenced batch, roughly 6 Films per call at the slowest settings; the
whole apply finished within the owned window.

Deviations. Each re-presented the same cursor after a lost or timed-out reply, which is a retry of an unanswered call and relies on the
tool's idempotency; it is not a retry of a known-failed write and not a replay of a known `not_applied` intent. The local apply ledger
is partial, so the number of apply pages, fresh writes, noops, uncertain/recovered/resumed calls and transport-unknown calls is
UNKNOWN in this document, as are exact per-phase D1 query totals and the UTC/Madrid window of each phase (the run spanned
2026-12-09 to 2026-12-12). Measured production throughput: about 12 to 14 Films per call (~21 s) at the start versus 20 to 22 (~21 s) after
resuming with the optimized planning, roughly 1.7x, not the 3x seen offline. The exact Film count equals the population at walk time and is not the number of writes of this run
(population drift; live writers indexed new admissions):

- Client 60 s timeouts, transport resets and one MCP connection drop: the same cursor was re-presented with a lower `writeCap`/`limit`
  and the answer checked for `uncertain`/`held`/`moved` (empty) and `noop` for already written Films. Idempotent by design.
- One `localization_checkpoint_settle_failed` stop at a single Film (tmdb range). Stopped as required, classified with `recover`
  (`not_applied`, no live receipt), then the Film was rewritten under a new request id. The superseded intent stays in the
  checkpoint as settled `not_applied`; it was not restored or cleaned up.
- Baseline drift: the Film population grew while the run was in progress (new admissions were indexed by the live writers); the
  final parity covers the population at walk time.

## Final complete parity (aggregate per the runbook)

One walk per dimension from its first key to its end, contiguous cursors, every range `rangeClean`, pins identical and stable on
every call (single responses answer `zeroDifferences:false` by construction when resumed; the aggregate is the proof):

| Dimension | Result |
| --- | --- |
| Film walk (`film:1...` to `film:zu4c`, `reachedEnd`) | every page: indexExact == examined; indexStale 0; projectionStale 0; held 0; absent 0; unavailable 0; orphanIndex 0 |
| Sort index walk (to end) | orphans 0 |
| Term index walk (to end) | orphans 0 |

Many parity calls (exact count not reconstructed here), all HTTP 200, `ok:true`, `failure:null`, 20.4 to 22.1 s each, 162 to 192 D1 queries per Film page.

## Checkpoint accounting (complete)

Complete read-only `status` walk over the run checkpoint, from the first request id to `hasMore:false`, one continuous cursor chain
(each call used the previous `nextCursor`), no duplicates, no gaps:

| Item | Value |
| --- | --- |
| Pages / intents examined | 543 pages (542 x 25 + 23) = 13,573 |
| applied (recordedState, disposition and receipt applied) | 13,571 |
| definite `not_applied` | 1 (superseded intent for one Film, no receipt; replaced by an applied intent for the same Film; never replayed) |
| resumable | 1 (a due failed receipt, below) |
| unknown / in-flight / unavailable | 0 / 0 / 0 |
| Pins on every page | filmPerson open gen 2, schema 73, owner review d1 open gen 1 |
| D1 queries | 104 per page, 96 on the last page: 56,464 in total (limit 1,000 per call) |

`unknown` is not counted as settled. The intermediate figure at page 356 (8,900 examined) matches the ledger. Run counts and
phase windows other than this walk are as stated under Apply.

### Exception A: superseded not_applied (page 279)

Recorded `not_applied`, classification `unknown`/`moved`, no receipt, revision 2. The Film was rewritten under a new request id
(page 269, applied, receipt applied revision 2) after the earlier `localization_checkpoint_settle_failed`. Accepted as definite `not_applied`;
no action.

### Exception B: due failed receipt, settled (page 356)

Before settlement: recordedState `unknown`, disposition `resumable`, classification `unknown`/`moved`, receipt `failed`, revision 3, next
attempt 2026-12-11T01:56:52Z. The Controller held it until 2026-12-12 and then approved the single same-intent settlement within the
existing owner GO. Preconditions were re-verified read-only first: main at `6fd791a` with a successful CI/CD run, pins fresh and unchanged,
the page 356 and page 413 records exactly as before.

One `resume_intent` call (full request id from the local ledger, fresh pins): HTTP 200, `ok:true`, `recordedState` and `state` `not_applied`,
reason `producer_source_changed`, `writes:0`, no settle error, 24 D1 queries. `writes:0` counts Film and index writes only; the call
is a receipt and checkpoint mutation (the receipt became abandoned and the checkpoint terminal `not_applied`). Follow-up read-only
`status` of both pages: the old record is `not_applied`/`not_applied`, classification `unknown`/`moved`, receipt `abandoned`, no
next attempt; every other item of both pages, including the second record below, is unchanged.

Aggregate after settlement: 13,571 applied + 2 definite `not_applied` = 13,573; resumable, unknown, in-flight and unavailable 0.
Delta accounting of the settlement phase: 1 `resume_intent`, 2 targeted `status` pages before and 2 after (not repeating the 543-page walk),
no `recover`, `apply_page` or `restore`.

### Observation: a second applied intent for the same Film (page 413)

The Film of Exception B has a second request id in the same run, applied with an applied receipt (revision 3). Chronology from the
local operator transcript (UTC, 2026-12-11): an `apply_page` call started 01:55:08 for the cursor after the Film range and the client
saw a transport reset at 01:55:38 with no body. The same cursor was re-presented at 01:55:40 with a lower `writeCap`; its reply at 01:56:08
reported 7 `noop` (already written) and 3 fresh writes, including the second request id of this Film. The failed receipt's next
attempt, 01:56:52, is consistent with a first attempt that had started about the same time. Hypothesis, not proven: the unanswered
call completed server-side concurrently with its re-presentation, and the record-time guard is cooperative, so each call recorded its own
intent for the Film. The first-call request id is not visible in the transcript (the reset reply carried no body), so the call that
recorded it is inferred, not observed, and hash order of request ids does not establish chronology. No code or production change was made
for this RCA; the Controller decides whether it is a protocol defect.

## Result and limits

The apply pages completed and the parity walks show the index exact for every admitted Film at walk time, with zero orphans in both index tables. The checkpoint is fully accounted with the settlement above. This is
not acceptance of AIR-877 as a whole and does not activate readers: AIR-899 stays blocked until the card's full acceptance.
