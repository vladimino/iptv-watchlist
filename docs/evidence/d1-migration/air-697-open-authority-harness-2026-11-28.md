# AIR-697: open-authority end-to-end harness and same-run admission continuation

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline evidence on the bundled Worker (no network, no Cloudflare, no production read or write). It follows the first slice, [facts before admission](air-697-facts-before-admission-2026-11-28.md) (PR #1098).

## Harness

`tests/letterboxd-sync-bundle-open-authority.mjs` builds the Worker bundle and runs whole Letterboxd Sync slots on the full migration chain with the authorities open as in production: Film/Person `d1/open`, Letterboxd admission `d1`, Watchlist `d1`, Ratings `d1`, membership `sync`, the receipt baseline recorded by the same code the owner operation runs, and the Letterboxd mode switched with `close_admission` then `complete`. Only the network is a deterministic fixture (Letterboxd pages, short links, the TMDB movie API). The identity resolver, the canonical writer, the receipts, the evidence writer and the membership reconcile are the real ones.

While building it, one environment prerequisite was found and recorded, not a product defect: without the receipt baseline the admission fails closed with `receipt_baseline_missing` and the row is deferred.

## What the harness proves

- **B (Bad Day-type, no Film and no fact before the scan).** One slot resolves the new id by the real identity check: exactly one Film (`film:tmdb:<id>`), a trusted tmdb plus letterboxd pair, one applied receipt each for `film_admission`, `film_external_ids` and `film_retention`, one `same_work` page-check evidence row (`route watchlist_admission`), Watchlist membership, a pending `enrichment_signal` row of kind `anchor_changed`, and exactly three source requests. A later slot with the same list is a no change: no second Film, no new receipt, no new request.
- **A (Outbreak/Hope-type, the Film exists).** A new Letterboxd id whose TMDB page names an existing Film is linked to that very Film as a trusted claim: no second Film, no bare lid-only Film row, the Film's revision moves forward, the Film is now a Watchlist member and the evidence names the existing movie.
- **More than three new ids.** Five new ids are all resolved in the slot that listed them, and the slot's persisted `watchlist_summary` is the aggregate of both admission steps: resolved 5, pending 0, 1 continuation step, stop `drained`, counters summed (checked 5, moved 5), `facts.drained true`. The Event payload is unchanged.
- **A real upstream outage.** With the TMDB API answering 503, the first check is a transport stop. The continuation does not start (the upstream was asked once, three requests), the slot finishes with the scan outcome preserved, the summary records `stop transport`, `steps 0`, `pending 4`, no Film is created, no attempt is used up and nothing is lost. The next slot, with the upstream healthy again, resolves all four ids once each.

- **Final authoritative read.** The slot summary reports `pending` and the overdue gauges from one read of the ledger after the last step (`readback: ledger`, `observation: complete`), not the values a step read before it settled its rows; a real-ledger test shows a resolved last overdue row no longer reported. An unreadable ledger, a missing gauge and an unknown pending total are unknown (`null`) with a typed stop (`pending_unknown`, never `drained`), and the known event counters are kept as partial counts.

Not claimed: the `anchor_changed` row is the causal signal the Film change writes; no rated-scope activation, `film_rated_admission` row, exact common operation key or enrichment runner is exercised here, so this is **not** evidence of an armed rated enrichment wake. Nothing here reads the user-facing card, the EPG join or any serving read model, so it does **not** prove the absence of a bare user-facing card, only of a bare Film row.

## Red before, green after

| Version of `src/` | Result |
| --- | --- |
| Before PR #1098 (`1992181`) | the harness fails at B: the row stays `pending`, `attempts 0`, no Film, no source request (the incident shape) |
| `main` after PR #1098 | B and A pass; fails at the five-id case: ids four and five stay `pending` with no attempt until the next six-hour slot |
| PR #1101 as first reviewed (`be1be87`) | the aggregate-summary assertions fail (the slot stored only the first step's three resolved and a stale pending total) and the unit tests of the gate and of `moved` fail (the continuation started unconditionally and counted attempted checks as progress) |
| PR #1101 at `2282b16` (first round of fixes) | the updated tests fail: no final read of the ledger (the last step's pre-settlement values), no `admissionStatusStep`, an unknown pending total read as drained |
| This change | all pass |

## Limits of this evidence

- The harness calls `step.do` directly and its clock does not advance during steps, so real Workflow replay, a real deadline and latency are **not** demonstrated. Offline timing is not production latency.
- The aggregate counts and stop reasons are asserted on the persisted slot summary; they are not yet shown by the Monitor and no SLA-breach status exists.
- A transport stop, an error and "no durable progress" are covered with the real adapters for the transport path (above) and with the repository-level adapters and unit tests for the rest; an unchanged-due-rows case with real adapters is not built.

## Scope and history

**Owner scope correction (PR comment, 28 Nov 2026 19:22 Madrid).** The acceptance of this slice is the **ordinary addition** (one or a handful of new ids in one sync); the 10-minute user-facing SLA is unchanged for it. A bulk of 1,000 new ids in one sync is not a requirement, and no resource envelope, exhaustion or load testing, provider metering research, limit increase or new orchestration belongs to this change. The existing three- and five-id fixtures are the evidence. Earlier statements in this report and in the PR about a 1,000-id workload, the Workflow subrequest budget and a "resource envelope" are superseded and have been removed.

**History, not a requirement.** An early one-off run with 60 new ids on the sqlite stand-in resolved all 60 in one slot (19 continuation steps after the in-phase step, 180 source requests, about 4 s offline). It is kept only as a record of how the continuation behaved; it is not production latency and sets no threshold.

## Still open on the card

- SLA-breach visibility and measured latency from snapshot commit to usable Film on the slot and Monitor.
- The real enrichment runner on fixtures (metadata, poster, credits, localization), the rated-scope activation and operation key, the user-facing card, the EPG join and the serving read model.
- Crash and replay scenarios between `scan_facts`, admission, link and membership with a clock that advances.
- Natural acceptance on fresh real additions and the owner's visual acceptance.
