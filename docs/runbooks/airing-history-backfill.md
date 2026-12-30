# Airing history one-time backfill: plan (AIR-1132, ADR 0298)

**Status: run once on 25 December 2026 under the owner approval** ([evidence](../evidence/d1-migration/air-1132-0106-apply-and-backfill-2026-12-25.md)). Another run is a new production write under its own owner approval; the number assignment, the 0106 apply, a merge or a deploy do not authorize it.

## What it does

[`scripts/airing-history-backfill.mjs`](../../scripts/airing-history-backfill.mjs) walks every retained `published` run of `published_epg_generation`, newest first, and copies the show rows that had started by that run's `published_at` (`created_at` if null) into `airing_history`, in pages of 2,000 rows (`--page`, at most 5,000). An older run never replaces a row: it only fills a missing `source_lid`, `source_tmdb` or `canonical_film_id` of the same `film_id`. So the latest capture wins, rows already written by live publications stay, and a repeated or interrupted run is safe to start again. Rows without `canonical_film_id` stay NULL; nothing is resolved.

```sh
node scripts/airing-history-backfill.mjs                                                  # counts only
node scripts/airing-history-backfill.mjs --apply --confirm apply-airing-history-backfill  # writes
```

## Before the approval is requested

- 0106 is applied and accepted ([plan](airing-history-0106-apply.md)); the script refuses while the table is absent.
- The dry run gives the number of runs and eligible rows (with repeats across runs). The reach and the row counts of production were not read.
- It must run **before** any pruning of old runs, or the owner accepts that loss (ADR 0298).

## Stop and recovery

A write with an unknown outcome is not retried; start the script again. Nothing is deleted. Record the dry run, the apply report and the resulting row count as dated evidence.

Offline proof: `tests/airing-history.mjs`.

## Airing rarity hold ([ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md))

While the projection tables exist, a write run sets `film_airing_rarity_state.repair_run` before its first history write and clears it only after marking the affected Films `stale`; until then every rarity answer is `unknown` and the maintenance step writes nothing. Its repair run is `apply-airing-history-backfill`, and it marks every Film of the history. An interrupted run leaves the state set, and only a repeat (same manifest) or its revert takes it over; another run is refused with `rarity_repair_held`. Do not clear the column by hand. Without the tables nothing changes.
