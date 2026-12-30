# AIR-1271 / AIR-1275: Airing Rarity filled, rare notifications activated

30 December 2026. Times are UTC. Counts only. The owner approved the fill and the activation in the session chat, after [migration 0122 was applied](d1-migration/air-1269-0122-apply-2026-12-30.md). Procedures: [fill](../runbooks/airing-rarity-backfill.md), [activation](../runbooks/airing-rarity-activation.md). This report describes that day only.

## Fill (AIR-1271)

Dry runs (no writes):

- 06:32: stopped on `D1 DB is overloaded`.
- 06:47-06:50: `coveredDays` 49, `windowSlots` 224,558, `windowUnattached` 0, rows read 824,618, rows written 0.

Apply:

1. 06:56, one-page canary: 91 rows; rows read 11,982, rows written 184.
2. The full run stopped after 4 pages on the same overload.
3. It was resumed from the stored cursor in runs of 5 pages with 20 s pauses.
4. After the last pages one run ended `not_complete` (`maintenance_failed`: D1 overloaded).
5. The retried run completed at 07:29: `fill_completed_at` 2026-12-30T07:29:12.954Z.

## Completion run

- Verification: 16,460 films, 15,473 rows, `different` 0, `stillDifferent` 0; independent sample of 200 with 0 mismatches; `stale` 0, `retired` 0.
- Readiness: reliable, `coveredDays` 49.
- Cost: rows read 1,707,856, rows written 40. This is the completion run only; the total over all runs was not summed.

## Calibration

| Slice | Films | `rare` | `notRare` | `unknown` | Rare with a current or future show (first known / returned / too soon) |
| --- | --- | --- | --- | --- | --- |
| Catalogue | 16,460 | 7,656 | 7,802 | 1,002 | 238 (12 / 87 / 139) |
| Watchlist | 493 | 90 | 358 | 45 | 27 (3 / 8 / 16) |

`likelyRareFinds`: 82 candidates, 0 likely.

The numbers are the estimate from airing days that the [runbook](../runbooks/airing-rarity-backfill.md#calibration) describes, not a count of notifications.

## Observations

- A film that is not rare and is in a silent current episode answers `unknown` until its next episode, as the table of [ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md) says.
- The site's programme read returned a rare status for a live show.

## Activation (AIR-1275)

- Dry run: `ready`.
- Apply at 08:17:25: `activated_at` 2026-12-30T08:17:25.581Z.
- Repeated dry run: `already_active`.

## Open

Acceptance of a natural hourly notification pass (`notification_pass` without `rare` in `skipped`) is not yet observed.
