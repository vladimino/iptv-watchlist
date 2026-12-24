# AIR-982: Person search index backfilled and readiness marker opened — 23 December 2026

[AIR-982](https://trello.com/c/vgbkePXK) · [ADR 0270](../../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) · [runbook](../../runbooks/person-search-index-backfill.md) · [earlier record: 0092 apply and first backfill calls](air-982-0092-apply-2026-12-22.md)

**Outcome: the backfill finished, a parity pass was clean and the marker is `open`.** Name search in the Admin UI is **not yet verified**: the page is behind Cloudflare Access and the check is the owner's. This page does not record acceptance of AIR-982.

The production calls, counts and log observations below are the executing session's report. No separate agent or person read them back, and the session that wrote this page did not call production. The [code reading](#inferred-cause-of-the-stale-units) was made from the repository.

## Backfill

| Stage | Report |
| --- | --- |
| First attempt | Stopped on `read_failed` (`overloaded`) at 200 Persons ([record](air-982-0092-apply-2026-12-22.md#backfill-started-and-stopped)); fixed by [PR 1951](https://github.com/vladimino/iptv-watchlist/pull/1951) (page cost follows the page, not the catalog) |
| Resumed run | About 86,650 Persons, until the operator stopped on the schema version moving from 92 to 93 (the unrelated [0093 apply](air-1007-0093-apply-2026-12-23.md), 01:06:41 UTC) |
| Second run | `requestId` `bf3-20261223-0001` to `0155`, 154,548 Persons |
| Repair sweep | `requestId` `bf3-…-0201` to `0289`, about 63 stale units rebuilt |

## Parity passes

| Pass | Result |
| --- | --- |
| `3094dc3c`, `a3443da6`, `9c99112d` | Each found 3 to 4 stale units and was abandoned |
| `1da20380-982f-43fa-b5cc-5d32ca5b0279` (after the sweep) | `gate.ok` |

Counts of the final pass: `examined` 242,255, `exact` 239,318, `retired` 2,937; every defect counter (`missing`, `stale`, `extra`, `unavailable`, `retiredWithoutRedirect`, `strays`) is 0.

## Marker

1. The first `open_marker` was refused `pass_behind` (8 ranges pending, 0 writes).
2. `parity` was run again on the same pass and was clean at 04:31:47 UTC.
3. The second `open_marker` (`bf3-20261223-0901`) opened the marker, `rewalkedRanges` 15.

## Worker logs

Two error lines matching `overloaded`, from a Discovery Workflow, appear between 00:00 and 02:00 UTC. They were not read, so they are not attributed. None appear between 02:00 and 04:40 UTC.

## Inferred cause of the stale units

**Inferred from the code and the timing; not proven.** No stale unit was compared with its expected rows, and the operator reports counts only.

What the code shows:

* Commit `c6fa9a97` ([AIR-1013](https://github.com/vladimino/iptv-watchlist/pull/1938)) changed `originalName()` in `src/domain/canonical-person-read-model.js`: a Cyrillic name of a `person:tmdb_*` record now sorts before every other name alias, whatever its type.
* The index builder input (`personSearchInputsOf` in `src/person-search-index-writer.js`, used by the writers and by the reconciler) takes that result as `originalName` and also passes it to `preferredName`. For an affected Person the expected unit can therefore differ from a stored one in the name order, the source bits and, when the Person has no accepted name fact, the sort key.
* `PERSON_SEARCH_BUILDER_VERSION` stayed `1`, so the change moved no parity pin.

Timing: the first Worker deploy that contains `c6fa9a97` is that of [main CI run 51213024389](https://github.com/vladimino/iptv-watchlist/actions/runs/51213024389) (deploy job completed 01:02:17 UTC; the commit's own run was cancelled). The resumed run ended at about the 01:06:41 UTC schema move, so most units it wrote can predate the new rule. This fits the stale units but does not show that they all came from it.

Effect on search: every stored name alias is indexed under both rules (up to the 64-name cap), so the difference is in ordering and source bits, not in which names exist.

## Gap: only a parity pass detects such a change

A change to any function the builder input depends on changes the expected unit without changing a stored row.

* The golden digest test (`tests/person-search-index-builder.mjs`) covers `buildPersonSearchRows` on given inputs, not the functions that derive those inputs.
* A writer rebuilds a unit only when it writes that Person.
* The builder version is a pin of a parity pass only. The marker does not record it, and the reader checks the marker state, not the version: once open, neither a version bump nor a rule change closes the marker or flags old units.

So after the marker is open, such drift is found only by running a parity pass, and repaired only by `apply`. Nothing runs either one automatically. No fix is part of this page.

## Limits

* The times of the individual backfill calls and of the three abandoned passes are not recorded here.
* The final pass proves the index at that time under the deployed code, not afterwards.
* Name search and browse in the Admin UI are not observed.
