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

Full parity walk: 15,182 Films examined; 1,310 index-exact, 13,872 stale (missing index units). Held 0, absent 0, orphans 0; the sort
and term orphan walks covered 1,523 rows each at that time (0 orphans).

## Apply

Bounded `apply_page` calls (the exact count is not reconstructed in this document and is unknown here) with `writeCap` 3 to 25 and `limit` 12 to 50, each within the 1,000-query meter (191 to 211 D1
queries per page at the tuned settings; about 320 on the slowest settings). The last page answered `ok:true, hasMore:false` at
cursor `film:zu4c`. Throughput was dominated by the per-write fenced batch, roughly 6 Films per call at the slowest settings; the
whole apply finished within the owned window.

Deviations, all handled without a blind retry:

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

## Checkpoint accounting

A full hash-ordered `status` walk over the run checkpoint (about 550 pages of 25 intents) has NOT been completed. One sampled page
(25 intents) showed all applied with applied receipts and unknown/in-flight/resumable 0. That sample and the clean apply replies
do not prove receipt settlement for intents created around lost replies or timeouts; the same-cursor re-presentations described
above were followed by parity, not by a status walk. Complete checkpoint accounting is open and is not claimed here.

## Result and limits

The apply pages completed and the parity walks show the index exact for every admitted Film at walk time, with zero orphans in both index tables. This is
not acceptance of AIR-877 as a whole and does not activate readers: AIR-899 stays blocked until the card's full acceptance.
