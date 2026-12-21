# AIR-815 D7: offline SLA proof on the numbered migration chain

21 Dec 2026. Offline only. Synthetic Film and lid ids. No production write, flag, census, forced Sync, or AIR-697 closure.

Card: https://trello.com/c/tUbTyFQe. Contract: [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) node D7; clock [ADR 0232](../../adr/0232-watchlist-discovery-handoff-and-acknowledgement.md) decision 6 (`SETTLE_CEILING_MS=600000` from `letterboxd_slot.closed_at`). Prerequisites AIR-814 and AIR-743 are Done on the board. AIR-697 stays Приостановлено.

**Verdict: offline PASS.** The numbered chain including `migrations/0076_watchlist_discovery_receipts.sql` settles the three ADR 0244 Film cases inside ten minutes from Sync close, with K ≤ 5, a large live backlog whose Watchlist obligation is addressed by `film_id`, a seeded no-fact backlog that stays background, typed absences, unknown ≠ absent, ceiling breach, and background fairness. Natural production acceptance is a separate observation and is **not PASS** ([natural evidence](air-815-d7-natural-acceptance-2026-12-21.md)).

## What the test proves

`tests/catalog-enrichment-d7-sla.mjs` applies every numbered `migrations/NNNN_*.sql` file, then:

| Criterion | Result |
| --- | --- |
| Handoff capability ≠ schema version | 0076 objects exist with wake `off` and no watermark. `settleReadyReceipts` returns `outcome:'off'` even after a live `schema_contract` version. Capture starts only at `installWatermark`. |
| Existing already-enriched | Identity + terminal usable core + proven coverage settle from stored facts with `breach` null, elapsed 30 s from `closed_at`. |
| Existing un-enriched | First settle is `metadata_pending`. O-2a `addressedFilms` selects only that Film (`parts:['core']`). After the C1 core outcome, settle is `settled`/`ready` at +120 s. |
| New Film | First settle is `identity_unresolved`. After admission (trusted lid + usable core), settle is `settled`/`ready` at +120 s. |
| Serving | Settled lids are absent from `readServingReadout.films`. |
| K per Sync | Twelve ready adds; one settler call records exactly `SETTLE_SLICE` (5) settlements. |
| Large live backlog | Eight earlier-due live Films fill a window of 3. The later-due un-enriched Watchlist Film is absent from the ordinary pick and is addressed by `film_id`. Without the occurrence summary the same Film stays behind FIFO. |
| Seeded no-fact backlog | Six Films with no Watchlist, rated, occurrence or EPG fact classify as `background` (`personal=false`, `available=false`) and are not addressed. |
| Availability-only | Ready core waiting only for coverage is `coverage_pending` and is not an addressed Film. |
| Typed absence | `decideSettlement` reason `typed_absence`; `usableCoreReadiness` state `typed_absence`. Not success. |
| Unknown ≠ absent | No coverage → `coverage_pending`; empty lookup without `absentProven` stays pending; only proven coverage absence settles `servingState:'absent'`. |
| Repeated adds | Add / remove / re-add: v1 `cancelled`/`superseded`; only the latest occurrence settles. |
| Retry | Unresolved receipt gets a future `due_at` and does not block a ready peer in the same chunk. |
| Ceiling | Pending after ten minutes stores `breach:'ceiling'`; serving reports `state:'breach'`, `success:false`. |
| Fairness | `nextClass` background share remains one committed background in eight. Unknown personal/availability stays `live`. |

## Out of this file

No production observation, no forced Letterboxd Sync, no flag or catch-up write, no AIR-697 Done. Owner product acceptance of the three live cases remains on the natural-acceptance page.
