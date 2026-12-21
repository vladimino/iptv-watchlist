# AIR-815 D7: natural-acceptance observation (not PASS)

21 Dec 2026, 00:56 Madrid (23:56 UTC 20 Dec), re-read 01:02 Madrid (00:02 UTC). Authorized Cloudflare D1 `SELECT` (`rows_written` 0 on every statement) and Workers deployments read. No production write, flag, Scheduled Task, Access change, census, forced Catalog Enrichment run, or Letterboxd Sync. `GET /api/watchlist` was not used. The 01:02 Madrid re-read matched the pins below: still zero `settled` acks, `MNfO` still pending `identity_unresolved` with `breach=ceiling`, latest slots unchanged. Next ordinary slots are 04:30 / 10:30 / 16:30 / 22:30 Madrid.

Card: https://trello.com/c/tUbTyFQe. Clock: [ADR 0232](../../adr/0232-watchlist-discovery-handoff-and-acknowledgement.md) decision 6 from `letterboxd_slot.closed_at`. Offline SLA: [AIR-815 D7 offline](air-815-d7-sla-offline-2026-12-21.md). Related: [AIR-743](https://trello.com/c/4WmOiVM0) Done, [AIR-814](https://trello.com/c/qW7SvUlp) Done, [AIR-697](https://trello.com/c/hgcBWBXg) stays Приостановлено, [AIR-960 S12](../architecture/air-960-s12-natural-acceptance-2026-12-20.md) already recorded the same pending lids.

**Verdict: not PASS.** Handoff capability is live. D6 catch-up is closed. The three Film cases (existing enriched, existing un-enriched, new) did not complete identity + usable core + availability-or-typed-absence within ten minutes of a natural Sync close in this window. Zero `settled` acknowledgement rows. After independent review and merge the card belongs in **Верификация**, not Готово. This page does not close AIR-697.

## Pins (this observation)

| Item | Observed |
| --- | --- |
| `origin/main` | `feb36e66` (AIR-926, [PR #1802](https://github.com/vladimino/iptv-watchlist/pull/1802)) |
| Worker `iptv` | version `d1ee1f25-2e12-4a09-aa9d-6cc20d068837` 100%, created 2026-12-20T23:45:47Z (00:45 Madrid 21 Dec), message `AIR-926: type control mapping remint throw as mapping_read_failed (#1802)` |
| Schema | `schema_contract` version **88** |
| Catalog Enrichment | control `active`, generation **10**, revision **11**, `universal_enabled=1`, `updated_at` 2026-12-20T11:45:11.093Z (12:45 Madrid 20 Dec), `updated_by` `vladimino@gmail.com` |
| Catch-up | `closed_at` 2026-12-20T22:23:54.724Z (23:23 Madrid 20 Dec), pass **149**, `last_residual=0`, revision 46452, cursor `film:zu4c`. (The table has no `state` column; closed means `closed_at` is set.) |
| Wake | `watchlist_discovery_wake` mode **capture**, generation **1** |
| Watermark / current | both version **32** (source idle, not ahead) |
| Listing | `watchlist_listing_capability` `sealed` generation **1**, `captured_through` **32** |
| Watchlist | `watchlist_authority` `d1`/`open` generation **3** |
| Handoff effects | `watchlist_effect` `discovery_handoff` **3**, all `done` |
| Writes this observation | none (`rows_written` 0) |

## Matrix

Class: **observed** = this L0 read; **offline** = `tests/catalog-enrichment-d7-sla.mjs`; **unproven** = required natural event did not happen in this window.

| Criterion | Class | Result |
| --- | --- | --- |
| Actual handoff capability (not schema version) | observed | **PASS for this window.** Capture on, watermark installed and equal to current, 0076 objects present. Schema 88 alone would not prove this; wake `off` after 0076 apply is the inert default. |
| D6 catch-up closed | observed | **PASS as closed row.** Pass 149, `last_residual=0`, `closed_at` set. AIR-814 is Done on the board. |
| Existing already-enriched, ≤10 min from `closed_at` | unproven | No `settled` ack row exists. Latest committed add slot is `2026-12-20T0430` (04:32 Madrid 20 Dec close). |
| Existing un-enriched, C1 then settle ≤10 min | unproven | Same: no settled receipt. |
| New Film, identity + core + availability/absence ≤10 min | unproven | Same. |
| Typed absence ≠ success | offline + observed pending | Offline PASS. Live pending `MNfO` is `identity_unresolved` with `breach=ceiling`, not a typed core absence. |
| K ≤ 5 / fairness | offline | PASS in the numbered-chain test. Not re-measured on a live Sync (no add in the last two slots). |
| Ceiling visible | observed | **PASS as typed breach.** `MNfO` pending, `reason=identity_unresolved`, `breach=ceiling`, `due_at` 2026-12-20T21:21:09.137Z (22:21 Madrid 20 Dec). Serving would report unfinished, never success. |

## Latest natural Sync slots

| `slot_key` | `closed_at` (UTC) | Madrid | `watchlist_outcome` |
| --- | --- | --- | --- |
| `2026-12-20T2230` | 2026-12-20T21:31:16.682Z | 22:31 20 Dec | `no_change` |
| `2026-12-20T1630` | 2026-12-20T15:32:24.831Z | 16:32 20 Dec | `no_change` |
| `2026-12-20T1030` | 2026-12-20T09:34:20.708Z | 10:34 20 Dec | `committed` (removal `3mQy` only) |
| `2026-12-20T0430` | 2026-12-20T03:32:21.852Z | 04:32 20 Dec | `committed` (adds `3mQy`, `MNfO`; remove `1W2q`) |

Ack census: `settled` **0**, `pending` **1** (`MNfO`), `cancelled` **4** (removals / superseded). `3mQy` add was cancelled `superseded` then removed. `MNfO` has no trusted `letterboxd` claim and no `film` row in this read.

Do not guess why `MNfO` is unresolved. Do not edit the Watchlist. Do not force a Sync.

## Unproven criterion (Верификация, not false PASS)

A natural Letterboxd Sync whose `watchlist_outcome` is `committed` with at least one live add, after which, within ten minutes of that slot's `closed_at`, each of the three Film shapes that actually occurred is: identified, has usable core or a typed core absence, and has availability or a typed positive absence, with the acknowledgement `settled` and `breach` null. Trigger: ordinary 04:30 / 10:30 / 16:30 / 22:30 Madrid slots. Until then D7 is offline PASS plus this gap.

Owner product acceptance of the live three cases is still required after independent review. Partial D7 evidence does not mark AIR-697 Done.

## Out of this delivery

No Watchlist edit, flag, force, production write, merge authorization, or closure of AIR-697. Code revert of the evidence PR changes no runtime.
