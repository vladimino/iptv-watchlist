# AIR-1101: original title G2 residual, after-run readback

Date: 31 Dec 2026 (UTC). SELECT-only reads of production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`); no write, no TMDB request, no flag, Task, lease or retry change. Before-picture: [offline package and production dry run](air-1101-g2-residual-dry-run-2026-12-24.md). Procedure: [original title re-read](../../runbooks/original-title-g2-rearm.md). The Product Owner approved closing AIR-1101 on 31 Dec 2026.

## What was armed

Signals `source_changed` / `tmdb` / `core` with `cause_ref=air_1101_g2_residual`: 5,559, the whole population of the dry run. All are `consumed`, acknowledged at their current version, with no `last_error`.

| `armed_at` (UTC) | Films |
| --- | --- |
| 24 Dec 17:27 | 200 |
| 24 Dec 18:40 to 25 Dec 11:37, ten batches of 500 | 5,000 |
| 25 Dec 13:31 | 359 |

## Result for the armed Films

| `core`/`tmdb` status | Films |
| --- | --- |
| `complete` | 5,542 |
| `complete_with_gaps` | 16 |
| `needs_attention` (`not_found_stopped`) | 1 |

- 5,558 Films carry `titleSource=tmdb` on `original_title`, bound to the stored value.
- The exception is `film:tmdb:1382341`: TMDB answers not found, so there is no original title to attest.
- 1,024 of the confirmed originals contain Cyrillic. The dry run counted 2,380 Cyrillic original titles in the residual before the re-read.

## Residual

All 16,810 terminal (`complete`, `complete_with_gaps`) `core`/`tmdb` rows at this readback, the armed ones included, have a value-bound `titleSource=tmdb`: residual 0 among terminal rows. Non-terminal rows, the Film above among them, are outside that population. This is a direct SQL check, not a new dry run of the operator.

## Difference from the card record

The last progress record on [AIR-1101](https://trello.com/c/H9Oyrhcp) (24 Dec, about 18:10 UTC) says the canary of 200 was slow behind the [ADR 0291](../../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md) front queue, and that no further batch would be armed until a 1:1 interleave was delivered. The signals show that the other 5,359 Films were armed from 24 Dec 18:40 to 25 Dec 13:31 UTC. The card does not record those batches, their owner GO, operator SHA-256 or D1 bookmarks, and this readback cannot recover them. The interleave was not delivered and is no longer needed for this residual.

## Not measured

Time from arming to settlement of each batch, TMDB request count and D1 cost. A row's `updated_at` moves on later refreshes, so it does not date the first re-read.
