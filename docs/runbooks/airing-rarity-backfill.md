# Airing Rarity fill and calibration (AIR-1271)

**Run on 30 December 2026** ([evidence](../evidence/air-1271-1275-airing-rarity-fill-activation-2026-12-30.md)). [`scripts/airing-rarity-fill.mjs`](../../scripts/airing-rarity-fill.mjs) is the one-off fill of [ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md) section 6, its verification and its calibration. A deploy or a schedule never runs it. ADR 0322 section 6 words the fill as run by the maintenance step once approved; it is an operator script that reuses that step's writer, so that the start is an explicit owner-approved act with a dry run, the fill does not spend the hourly invocation's query budget, and completion waits for verification. Each production write needs the owner's operation-specific approval (ADR 0322 phase 4).

## Preconditions

1. The [projection schema](airing-rarity-schema-apply.md) (migration 0122) is applied. Without the tables `--apply` and `--close` stop with `schema_absent`; the dry run still reads.
2. The maintenance step is deployed (it is inert until the fill starts).
3. The [history attach](airing-history-attach.md) is done as far as identity is proven. The dry run reports `windowUnattached`; unattached slots make a Film look rarer than it is.
4. No history repair is in progress (`repair_run` is NULL).
5. The `D1_BACKFILL_*` operator credentials.

## Steps

| Step | Command (`node scripts/airing-rarity-fill.mjs ...`) | Writes |
| --- | --- | --- |
| 1. Dry run | no arguments | none |
| 2. Fill | `--apply --confirm apply-airing-rarity-fill` (a first canary: add `--max-pages 1`) | the two projection tables |
| 3. Resume after a stop | the same command | the same |
| Close readiness | `--close --confirm close-airing-rarity` | `fill_completed_at = NULL` |
| Fill again from the start | step 2 with `--restart` | the same |

Options: `--page <n>` Films of one page (default 200, at most 400), `--max-pages <n>`, `--sample <n>` Films of the independent check (default 200).

Progress lines go to stderr, the report to stdout. Both carry `cost.rowsRead` and `cost.rowsWritten` (D1 meta; writes include index writes). Keep both outputs as evidence; they name film ids in verification examples only.

## What `--apply` does

1. Stores `fill_started_at`, `strict_from_day` (the Madrid day of the first replay-marked publication minus 72 h), `early_covered_days` and `history_since`. It stops with `no_marked_generation` or `history_empty`.
2. Walks the catalogue by film id and computes each page with the maintenance writer's `recomputeRarity()`: compare-and-set rows and a stored cursor, both refused under a history repair or after one (`repair_epoch`). A page whose row another writer moved is computed again.
3. Runs maintenance passes until one covers the pinned publication. They fold merges and take the owed episode snapshots.
4. Verifies: every Film's stored days against the facts (a difference is recomputed once, against the run pinned at that moment), where stored days are the days of the 60-day window and only the latest day before it, at most 6; an independent recomputation of a sample (5 and 6 days, merged, Watchlist and a spread), no `stale` row and no row of a retired id.
5. Only then sets `fill_completed_at` and clears `needs_refill`, and reports `readiness` and the calibration.

It never sets `activated_at` and writes no notification: the snapshots of current episodes are a silent baseline.

## Outcomes

| Report | Meaning and action |
| --- | --- |
| `complete` | Filled and verified. `readiness.reliable` can still be false (`coverage_thin` under 45 covered days, `notification_pass_late`); it needs no further write |
| `already_complete` | Nothing to do |
| `partial` | `--max-pages` or a contended page. Run again |
| `not_complete` (`maintenance_*`, `publication_not_covered`, `verification_failed`) | Readiness stays closed. Run again; a repeated `verification_failed` is a defect: stop and record the report |
| stop `repair_in_progress` | Finish the history repair by its own protocol, then run again |
| stop `state_moved` | A repair or another fill ran meanwhile. Run again |
| stop `write_uncertain` | A write's outcome is unknown; it is not retried. Run the same command again |
| stop `schema_absent`, `generation_unreadable` | Fix the precondition |

A stored fill older than 60 days, or `needs_refill`, restarts the fill from the beginning by itself.

## Calibration

Catalogue and Watchlist slices: Films by airing days in the window (0 to 5, `6plus`), `rare`, `notRare`, `unknown` and `unknownShare`, and for rare Films with a current or future show: first known, returned (the covered days since the previous airing are at least `reminder.gap_days`) and too soon. `likelyRareFinds` adds: not in the Watchlist, unwatched, and a present prediction above the exceptional-find thresholds. `windowSlots` and `windowUnattached` give the unattached share.

The numbers are an estimate from airing days: they apply no episode hold and no reliability gate, and take today as the episode day. Show them to the owner before phases 5 and 6.

Reads are keyset pages and reads by film id, plus a few whole reads of small sets (redirects, Watchlist, the pinned run). The apply reads the history of the catalogue three times (fill, verification, calibration). Each report states its run's cost; the [30 December 2026 run](../evidence/air-1271-1275-airing-rarity-fill-activation-2026-12-30.md) did not sum the total over all runs.

## Stop and recovery

**Stop a running `--apply` before `--close`** and check that its process has ended: an apply still running can set `fill_completed_at` after the close and reopen readiness.

Stop by interrupting the process: the cursor and compare-and-set rows make a repeat safe. `--close` makes every answer `unknown` at once; the maintenance step keeps the rows current, and a later `--apply` verifies and reopens. The rows are derived: they can be filled again from the authorities.

Offline proof: `tests/airing-rarity-fill.mjs`.
