# ADR 0303: the owner pauses background work through one D1 table checked before every start and step

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2310#issuecomment-8075352637  
**Related work:** AIR-1157 (https://trello.com/c/VRXRfExa)  
**Supersedes:** None  
**Superseded by:** None  
**Amended by:** [ADR 0315](0315-display-counts-come-from-one-stored-summary.md) (2026-12-26): the display-summary step is not held by the pause

## Context

The owner asked for a Settings page that lists every background process, pauses each one, and stops all of them. Only Catalog Enrichment had an owner pause; the Watchlist scan had a drain switch; `PERSON_ENRICHMENT_EXECUTOR` off only returns people work to the enrichment drain. The existing control tables belong to their domains and have fixed keys.

## Decision

- One table `background_pause` (migration 0110): one row per process (`epg`, `discovery`, `letterboxd`, `people`, `producer`, `posters`, `predictions`, `notifications`) and `all`. No row means not paused.
- Every cron branch, Workflow step boundary and prediction batch start reads at most two rows (its own and `all`). No table: not held. A failed read: a start is held; a running Workflow (EPG, Discovery, Letterboxd, catalog processing, enrichment, people) that has not read a pause goes on to its own step, whose existing database retry handles the failure, and one already parked stays parked.
- A held Workflow sleeps in 15-minute steps at a boundary and continues the same instance; nothing is leased or charged while it sleeps. After a bounded number of sleeps it ends and its reconcile starts it again. Catalog Enrichment retires its instance through its existing pause path.
- A held process refuses new prediction runs with `background_paused`; a run already started may finish; `dryRun` is allowed.
- Monitoring and its alerts are never held (owner decision). Actions the owner starts by hand keep working, including the Letterboxd archive import and the Person search index run, and their own reconcile.
- Catalog Enrichment keeps its existing pause as its own switch; that switch also stops the people executor. People have a separate pause.
- Every pause and resume on the page asks for confirmation. «Обзор» reads the same rows: a held process is never green and «stop all» is shown as red; an unread pause takes green away.
- While 0110 is not applied the page says that pause and «stop all» are unavailable and that they stop nothing.

Delivered by the change: code. Not done by it: applying 0110 (separate owner GO).

## Alternatives considered

- Reuse an existing control table: rejected, each is owned by one domain and accepts only its own keys.
- A KV or R2 document: not considered beyond the storage rule that operational state lives in D1.

## Consequences

One small read per background start and step. A D1 read failure delays background work instead of running it against the owner's choice. A pause longer than a Letterboxd slot window ends that phase as interrupted and later slots are recorded as missed. The Monitor may report delays while processes are held.

## Recovery and migration boundary

Resume removes the hold without losing work. A Worker rollback ignores the table. Applying 0110 and every pause click in production are production writes; this ADR authorizes neither.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2310#issuecomment-8075352637
- **Implementation:** the pull request of AIR-1157
- **Dated verification:** offline tests only (`tests/background-pause.mjs`)
- **Uncertainty:** behaviour with a real Workflow sleeping for days is not observed in production.

## Follow-ups

Feature flags and editable parameters on the same page (phase 2).
