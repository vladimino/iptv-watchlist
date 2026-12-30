# AIR-818: measurement before retiring the EPG Film metadata input (30 December 2026)

Read-only production D1 SELECTs on 30 December 2026, about 21:40-22:00 UTC. No write, no forced run.

Card: https://trello.com/c/FRFgtI1w. Contract: [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) node D8c. Runbook: [EPG Film metadata input retirement](../../runbooks/epg-film-metadata-retirement.md).

## EPG receipts

`canonical_write_receipt`, `origin='epg'`, `operation='film_facts'`: 733 applied receipts from 24 November to 26 December 2026, 1 field fill, 0 adoptions, 0 replacements. No later receipt exists; the reason was not investigated.

## Coverage of canonical Films (16 615, redirects excluded)

| Field | With value | Value with a Catalog Enrichment provenance row | Without a row | Missing |
| --- | --- | --- | --- | --- |
| year | 16 606 | 16 606 | 0 | 9 |
| runtime | 16 596 | 16 596 | 0 | 19 |
| synopsis | 16 611 | 16 611 | 0 | 4 |
| poster | 16 584 | 16 562 | 22 | 31 |
| url | 16 612 | 16 612 | 0 | 3 |
| genres | 16 591 | 16 591 | 0 | 24 |

Of the 13 818 Films that have a published show: 1 without year, 2 without runtime, 1 without synopsis, 8 without genres, 16 without poster, while the EPG input was still on.

## Latency, fairness, cost

- Latency: [D7 natural acceptance](air-815-d7-natural-acceptance-2026-12-23.md) and [offline proof](air-815-d7-sla-offline-2026-12-21.md).
- Drain, last 1 000 ticks (29-30 December): 5 931 live and 1 534 background commits (about 21 % background, above the one in eight floor); 896 389 statements in 21 417 steps (about 42 a step).

## Not measured, accepted by the owner

ADR 0244 also lists rows read and written per drain step and per catch-up page, and the old-versus-derived class census. The tick records hold no row counts and no census was found. The owner was told both are missing and chose to retire: the change removes one writer of the EPG pass and does not touch the drain.

## Owner GO

30 December 2026, in the coordinator session: retire the EPG Film metadata input.
