# ADR 0314: Old published EPG generations lose their content rows

**Status:** Proposed
**Original decision date:** not decided
**Recorded at:** 2026-12-26
**Approval source:** not documented. The owner approved preparing this record (2026-12-26); no option is accepted.
**Related work:** [AIR-1133](https://trello.com/c/TdlUBqds); [AIR-1132](https://trello.com/c/A6vKoMtG)
**Supersedes:** None (the pruning decision that [ADR 0298](0298-airing-history-is-one-compact-row-per-broadcast-slot.md) leaves open)
**Superseded by:** None

## Context

Every publication stores a full generation in `published_epg_show`, `published_epg_member` and `published_epg_document`, and nothing removes an earlier one. The database limit is 10 GB.

Measured on production by read-only queries on 2026-12-26 (schema version 112, 3.55 GB): 53 generations. All but the three newest hold 619,886 show rows, 39,112 member rows and 2,976 document rows (176 MB of document text). The space they occupy with indexes, about 0.45 GB, and the growth, about 13 MB a day, are estimates, not measured per table.

Readers of generations other than the pinned one, by code:

| Reader | What it reads | Effect of removing old rows |
| --- | --- | --- |
| Finds, guide, availability and Predictions priority carry-over ([ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md), `CARRY_PICK_SQL`) | The newest earlier replayed generation | None while it is kept |
| Notification reconciler, stored history (`HISTORY_SQL`, [ADR 0291](0291-notification-center-reconciles-one-notification-per-film-episode.md)) | The latest attached show of a Film in **any** generation | A Film with no episode row can lose its earlier show and open a "first" episode. 13 Films have no episode row and no `airing_history` row |
| Notification reconciler, covered days (`COVERAGE_SQL`) | Every published and replayed generation since the gap start, and its latest show start | A generation with no rows stops counting. With only a few generations kept the 14 covered days can never be reached, so new episodes stop opening |

Every other reader of show, member or document rows takes the pinned generation or the carry pair. Repeated publication, carry selection and publication times read the `published_epg_generation` header only. Only `published_epg_member` and `published_epg_document` have a foreign key, to that header. No trigger or view names a `published_epg_*` table.

`airing_history` coverage, same date: for each of the 52 generations before the pinned one, every slot that had started by that generation's publication has an `airing_history` row at the same `(channel_id, start_ms)`; none is missing, and no attached canonical Film is lost where the Film reference is the same. Some slots carry another Film there, because a later capture wins (ADR 0298). The pinned generation is not captured yet, as designed.

## Decision

Proposed, not accepted.

1. **What goes.** The `published_epg_show`, `published_epg_member` and `published_epg_document` rows of a generation that is not kept. Generation headers, stage headers, stage chunks and `airing_history` stay.
2. **What stays.** The pinned generation; the two publications before it (the margin); the newest earlier replayed generation, whether or not it is among them.
3. **Proof before deletion.** A generation is pruned only if each of its slots started by its own publication time has an `airing_history` row. Otherwise it stays and is reported. The deletion batch re-checks that it is not kept.
4. **Readers change first.** Stored history also reads `airing_history`. Covered days count a generation that has no show rows from its header: the publication time stands in for the latest show start. With daily publications the covered days stay the same; after a gap of several days they can be fewer, never more.
5. **One mechanism.** A bounded step after publication prunes what has left the kept set, and drains the backlog the same way. No new scheduler. It is delivered inert; activation, which starts the production deletion, needs a separate owner approval.

## Alternatives considered

| Option | Result | Trade-off |
| --- | --- | --- |
| A. Decision above (recommended) | Removes about 0.45 GB and the generation growth | Two reader changes; old per-generation detail is gone |
| B. Same deletion, run by hand when needed, no automatic step | Same space after each run | Growth returns between runs; each run needs a script and an approval |
| C. Keep every generation of the last 21 days, no reader change for covered days | About 20 generations stay, roughly 0.2 GB (estimate) | Stored history still needs its change; the retention is tied to the notification gap rule |
| D. Keep everything | No work, no loss | Generation growth continues against the limit |

A wider margin (for example seven publications) is a variant of A: more recovery room for about 9 MB per extra generation (estimate).

## Consequences

- Lost for pruned generations: the programme and Watchlist documents, membership, `match_reason`, slots that had not started at publication, and the values of a slot that a later capture replaced.
- `airing_history` becomes the only long-term record of airings. A missed capture keeps a generation until someone resolves it.
- The first drain writes several million rows including index writes (estimate).

## Recovery and migration boundary

Design only: no code, migration or production write. No schema change is expected. Deleted rows are recoverable only through D1 Time Travel within its retention window, which restores the whole database, not these tables alone. Reverting the code stops further deletion and restores nothing.

## Evidence

- **Original decision:** none yet.
- **Implementation:** none.
- **Dated verification:** read-only D1 queries, 2026-12-26, reported above; reader list from `main` at `29e93e83`.
- **Uncertainty:** per-table size was not measured; the notification effect is read from code, not reproduced.

## Follow-ups

After acceptance: the reader changes, then the inert pruning step, then the activation approval.
