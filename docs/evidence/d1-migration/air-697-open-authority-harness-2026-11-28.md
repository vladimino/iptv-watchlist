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

Not claimed: the `anchor_changed` row is the causal signal the Film change writes; no rated-scope activation, `film_rated_admission` row, exact common operation key or enrichment runner is exercised here, so this is **not** evidence of an armed rated enrichment wake. Nothing here reads the user-facing card, the EPG join or any serving read model, so it does **not** prove the absence of a bare user-facing card, only of a bare Film row.

## Red before, green after

| Version of `src/` | Result |
| --- | --- |
| Before PR #1098 (`1992181`) | the harness fails at B: the row stays `pending`, `attempts 0`, no Film, no source request (the incident shape) |
| `main` after PR #1098 | B and A pass; fails at the five-id case: ids four and five stay `pending` with no attempt until the next six-hour slot |
| PR #1101 as first reviewed (`be1be87`) | the aggregate-summary assertions fail (the slot stored only the first step's three resolved and a stale pending total) and the unit tests of the gate and of `moved` fail (the continuation started unconditionally and counted attempted checks as progress) |
| This change | all pass |

## Limits of this evidence

- The harness calls `step.do` directly and its clock does not advance during steps, so real Workflow replay, a real deadline and latency are **not** demonstrated. Offline timing is not production latency.
- The aggregate counts and stop reasons are asserted on the persisted slot summary; they are not yet shown by the Monitor and no SLA-breach status exists.
- A transport stop, an error and "no durable progress" are covered with the real adapters for the transport path (above) and with the repository-level adapters and unit tests for the rest; an unchanged-due-rows case with real adapters is not built.

## Measurements and the 1000-id question (offline, not production SLA proof)

One admission step handles at most three ids. Per admitted id the harness measured **3 source requests and about 233 D1 executions** (counted at `run/first/all/raw` and one per `batch`; the slope between 30 and 60 new ids, plus about 500 fixed per slot). A one-off run with 60 new ids resolved all 60 in one slot (19 continuation steps after the in-phase step, 180 source requests, about 14,500 D1 executions, about 4 s on the sqlite stand-in); real latency depends on upstream response time and the shared cooldown, which are not modelled.

Cloudflare documentation read on 28 Nov 2026 (not an account observation): Workers Paid allows **10,000 steps per Workflow instance by default (configurable to 25,000)**, so the repository's `LIMITS.stepCap` of 200 is a design constant, not a provider limit; step billing is 500,000 steps per month included on Paid; and the default of **10,000 subrequests per Workflow instance** (the limits table says "10,000/request"; configurable to 10 million with `limits.subrequests`, which `wrangler.jsonc` does not set) counts fetches and D1 requests alike. At about 236 subrequests per admitted id, **if that limit is cumulative per instance, a single instance would reach it at about 40 new ids, long before the step cap**; if it is per step, one step (about 700) is far below it. The documentation does not settle which, and no production observation was made. A new bulk of 1000 ids would need about 3000 source requests and 334 steps.

This is an open question to settle with evidence before any material decision: the Coordinator can read the Workflow's `exceededResources` outcomes and subrequest counts of a real multi-step run read-only, and the owner would decide on `limits.subrequests`, the cap or a split of the work only after that. This change does not raise the cap, change `wrangler.jsonc` or accept a six-hour spillover as a target. **Risk to weigh at review:** if the limit is cumulative, a slot with many new ids could exhaust it inside the continuation and the later steps of the same instance (reconciliation, close, delivery) could fail; the slot would then be recovered as an unclosed slot by the next tick. The continuation records the failed step and ends, but cannot prevent that.

## Still open on the card

- SLA-breach visibility and measured latency from snapshot commit to usable Film on the slot and Monitor.
- The real enrichment runner on fixtures (metadata, poster, credits, localization), the rated-scope activation and operation key, the user-facing card, the EPG join and the serving read model.
- Crash and replay scenarios between `scan_facts`, admission, link and membership with a clock that advances.
- The decision on the 1000-id workload, after the subrequest accounting above is verified.
- Natural acceptance on fresh real additions and the owner's visual acceptance.
