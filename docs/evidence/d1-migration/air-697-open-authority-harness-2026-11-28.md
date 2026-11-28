# AIR-697: open-authority end-to-end harness and same-run admission continuation

[AIR-697](https://trello.com/c/hgcBWBXg) · 28 November 2026 · offline evidence on the bundled Worker (no network, no Cloudflare, no production read or write). It follows the first slice, [facts before admission](air-697-facts-before-admission-2026-11-28.md) (PR #1098).

## Harness

`tests/letterboxd-sync-bundle-open-authority.mjs` builds the Worker bundle and runs whole Letterboxd Sync slots on the full migration chain with the authorities open as in production: Film/Person `d1/open`, Letterboxd admission `d1`, Watchlist `d1`, Ratings `d1`, membership `sync`, the receipt baseline recorded by the same code the owner operation runs, and the Letterboxd mode switched with `close_admission` then `complete`. Only the network is a deterministic fixture (Letterboxd pages, short links, the TMDB movie API). The identity resolver, the canonical writer, the receipts, the evidence writer and the membership reconcile are the real ones.

While building it, one environment prerequisite was found and recorded, not a product defect: without the receipt baseline the admission fails closed with `receipt_baseline_missing` and the row is deferred.

## What the harness proves

- **B (Bad Day-type, no Film and no fact before the scan).** One slot resolves the new id by the real identity check: exactly one Film (`film:tmdb:<id>`), a trusted tmdb plus letterboxd pair, one applied receipt each for `film_admission`, `film_external_ids` and `film_retention`, one `same_work` page-check evidence row (`route watchlist_admission`), Watchlist membership, an armed `enrichment_signal` (`anchor_changed`, pending) and exactly three source requests. A later slot with the same list is a no change: no second Film, no new receipt, no new request.
- **A (Outbreak/Hope-type, the Film exists).** A new Letterboxd id whose TMDB page names an existing Film is linked to that very Film as a trusted claim: no second Film, no bare card, the Film's revision moves forward, the Film is now a Watchlist member and the evidence names the existing movie.
- **More than three new ids.** Five new ids are all resolved in the slot that listed them.

## Red before, green after

| Version of `src/` | Result of the harness |
| --- | --- |
| Before PR #1098 (`1992181`) | fails at B: the row stays `pending`, `attempts 0`, no Film, and no source request (the incident shape) |
| `main` after PR #1098 | B and A pass; fails at the five-id case: ids four and five stay `pending` with no attempt until the next six-hour slot |
| This change | all pass |

## Measurements (offline, not production SLA proof)

One admission step handles at most three ids and costs three source requests per id (short link, Letterboxd film page, TMDB movie). A one-off run with 60 new ids resolved all 60 in one slot with 19 continuation steps after the in-phase step, 180 source requests and about 4 s of offline time on the sqlite stand-in. Real latency is dominated by upstream response time and the shared cooldown, which this harness does not model.

## Open, stated and not rounded up

- **Mixed bulk of 1000 new ids.** The continuation is bounded by the existing `LIMITS.stepCap` (200), so about 600 ids per run; the rest wait for the next slot. Reaching 1000 in one run needs about 3000 source requests and 334 steps. Whether to raise the cap, split the work differently or accept a measured bulk exception is a material product and upstream-limit trade-off and is left to the owner with these numbers; this change does not raise the cap.
- **SLA-breach visibility.** The continuation's stop reason (`transport`, `admission_failed`, no progress) is on the Workflow step result only; it is not stored on the slot or shown by the Monitor, and no measured latency from snapshot commit to usable Film is recorded yet.
- **Enrichment.** The causal enrichment signal is armed, but the real enrichment runner has not been run against fixtures in this harness; no claim is made about metadata, poster, credits or localization of the new Film, nor about the user-facing card and showings (the EPG join and the serving read model are not covered here).
- **Failure and crash paths.** Transport outage, ambiguous identity, cooldown and a crash between `scan_facts`, admission, link and membership are covered by the existing unit suites and the shared fences, not by new bundle scenarios here.
- Natural acceptance on fresh real additions and the owner's visual acceptance are still required.
