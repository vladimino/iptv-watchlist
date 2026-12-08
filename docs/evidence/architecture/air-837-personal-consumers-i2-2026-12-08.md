# AIR-837: Personal D1 I2 — consumer predicates and the typed API (inert), offline

Date: 8 Dec 2026 (UTC). Scope: L0 offline only. No production read or write, no schema apply (no migration number reserved, no SQL changed), no flag, Task or marker change, no activation. The live authority (`ratings_document`/`ratings_view`) and its readers/writers are untouched; the only live-code edits are the four client predicates in `public/app.js`, inert while no payload carries the typed entry.

## What was delivered

The consumer layer of [ADR 0246](../../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decisions 5 and 7 (node I2), proven offline and — on the server — wired to nothing:

- `src/personal-consumers.js` — the ONE routing decision (`readPersonalConsumerAuthority`/`stageAuthority`: `legacy` until a flip is recorded, `d1` open at the flip generation, typed `unavailable` when a recorded flip no longer matches — never a legacy fallback after the flip), the shared terms (`readPersonalConsumerTerms`: the typed reader's chunked batch reads by resolved `film.id` plus sealed listing evidence pinned at the Stage A flip generation, chunked through `everListed`; lagged/unsealed/mismatched evidence or an unreadable read refuses the whole batch, per-film failures stay per-film), and the adapters: Finds exclusion terms, Film Page typed fields over a preserved page, enrichment-view attach, footer candidate counting over the caller's prediction buckets, and the diagnostics rating disposition. `consumed` is re-derived from the typed facts and complete coverage gates both presentation buckets. The module resolves no identity (the caller hands over `film.id` and verified keys) and adds no runtime dependence on Predictions, Search or Enrichment.
- Client predicates in `public/app.js` — the viewing filter, `catalogIsDiscoveryNew`, `findsEligible` and `similarRewatch` share one typed-entry validator over the enrichment item's `personal` field: absent = today's legacy predicate byte-identically (including the viewing filter's watched-ignoring quirk and the `ratingsLoaded` gate), present and well-formed = typed consumed/coverage only, present but malformed = fail closed into neither bucket with no legacy fallback (no dual-read).
- Deliberately unchanged, recorded in the contract: the live FilmAggregate builder (adoption point is the AIR-842 `readPersonalAggregateSection` at the flip), the Events removal rating (confirmed half-star only), the prediction queue rebuild's view read (this node's scope enumeration does not include it), and every live server route (adoption is the mechanical flip-time wiring the routing was built for).

## Scenario matrix and where it is proven

| Area | Test |
| --- | --- |
| Routing: absent schema/marker and never-flipped -> `legacy`; open at flip generation -> `d1`; moved/held after a recorded flip -> typed `unavailable`, never legacy | `tests/personal-consumers.mjs` A |
| Terms: complete-empty / explicit false / explicit none are candidates; rated, watched=true and false+rating consumed; pending/conflict coverage is neither bucket; listed-by-evidence and unresolved-identity exclusions; bad keys `listedUnknown`; duplicate addressing pinned | consumers B |
| Whole-batch refusal: unsealed, lagged and generation-mismatched evidence sets; keyless items never read an empty set as proved | consumers B |
| Film Page fields: tri-state `watched`/`rating`, coverage carried, compat `actualRating` shadow, non-Personal fields preserved, facts hidden when unavailable, inputs unmutated | consumers C |
| Enrichment attach: per-entry typed object, unresolved entry typed `unavailable`, other fields and inputs untouched | consumers C |
| Footer: only complete unconsumed unlisted candidates in the caller's prediction buckets count; `legacy` and whole-`unknown` shapes preserved | consumers C |
| Diagnostics: `rated`/`unrated` only under complete coverage; partial is `unknown`, never silently eligible | consumers C |
| Client matrix over `eligible`, `catalogIsDiscoveryNew`/`catalogBadge`, `findsEligible`, `similarRewatch`: typed complete-empty/false/none, rated, false+rating, partial/conflict/unavailable, malformed, lying payload flags, and the legacy payloads beside each (unchanged) | `tests/personal-consumers-client.mjs` |
| Dormancy: no live file names the module, the real Worker bundle holds none of its identifiers, reads write nothing (authority generation and fact rows unchanged) | consumers D |

Existing neighbouring suites stay green on this tree (typed reader/writer family, aggregate exits, listing evidence, Finds, FilmAggregate, personal filters); the full-suite status is recorded in the PR (exact HEAD) rather than here.

## Limits

Offline SQLite stand-in over the real migration chain plus the staged Personal and listing-evidence schemas, and the real client bundle (`public/app.js`) in a vm; not a D1 run and not a browser run. The flip-generation pin seam is fail-closed by construction: G3 must record Stage A at the sealed listing capability generation or the evidence terms answer `unavailable`. No production cardinality, route latency, natural-run or user-visible behaviour claim is made; the typed payload exists nowhere in production until the separately owner-gated Stage A activation wires the adapters.
