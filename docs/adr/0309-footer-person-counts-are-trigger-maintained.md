# ADR 0309: The footer's Person counts are kept by triggers

**Status:** Accepted
**Original decision date:** 2026-12-26
**Recorded at:** 2026-12-26
**Approval source:** [owner decision, recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2342#issuecomment-8090393634)
**Related work:** AIR-1184 (follow-up of AIR-1152)
**Supersedes:** None
**Superseded by:** None

## Context

[ADR 0302](0302-footer-reads-recognition-on-demand-and-shows-paused-states.md) hides the «Люди» block because no counting pass may be added for the footer (AIR-993), and its amendment 1 shows Person work rows, not people. The owner decided that the block comes from a trigger-maintained aggregate. Production on 26 Dec 2026 (read only, schema 111): 260,620 `person` rows, 16,932 redirects, 243,688 rows of `person_search_sort`, about 1.29 million rows of `person_enrichment_state`, 15,229 portrait rows.

## Decision

1. **One definition.** The view `person_footer_flags_now` says what is counted for one Person. The triggers, the backfill and the drift check read it.
2. **Who is a Person.** One with a `person_search_sort` row (a canonical Person; a retired id has none).
3. **Rows.** Всего людей; с русским именем (the search index holds a preferred name, the answer of the one name policy of ADR 0236, which includes an owner name in any script); с портретом (a `present` portrait source row); имя в очереди and портрет в очереди (a `due` or `deferred_repair` work row of that part); отложены после ошибки (`deferred_repair`, or `due` with a retry time; a wait for the shared upstream cooldown is not counted); нет в источниках (no Russian name; at least one name source answered, `complete` or `complete_with_gaps`; none is due, deferred or waiting for the owner; and a history-cohort Person has a finished AI row. `not_applicable` rows alone, where nobody was asked, are not counted); требуют твоего решения (a `needs_attention` row, shown only above 0). The rows overlap and do not add up to the total. «нет в источниках» is deliberately narrow: a history Person that the AI step will never take (for example without a stored original name) gets no AI row and is left out; a model refusal that is asked once more with the stronger model is counted meanwhile.
4. **Storage.** `person_footer_flags` has one row per Person, rewritten only when a value changes. `person_footer_totals` is one row moved by the triggers of the flags table. SQL `changes()`, which the writers assert, does not include trigger rows.
5. **Readiness.** The footer shows the numbers only after the backfill set `ready`. An absent schema or an unfinished backfill is no number and no block, never zero.
6. **Read.** One primary-key row, in the `recognition` part (details open only). When it is ready, the «Метаданные» card names its queue in people (either part queued) and the work-row measurement of ADR 0302 amendment 1 is not read.
7. **Backfill, check and repair** are operator commands (`scripts/person-footer-counts.mjs`). The Worker writes none of the three tables.

```mermaid
flowchart LR
  S[person_enrichment_state] -->|triggers| F[person_footer_flags]
  N[person_search_sort and person_search_term] -->|triggers| F
  P[person_portrait_source] -->|triggers| F
  B[operator backfill and repair] --> F
  F -->|triggers| T[person_footer_totals, one row]
  T -->|one row read, when ready| W[footer, recognition part]
```

## Alternatives considered

- Counting passes, periodic or per request: excluded by the owner decision and the read cost.
- Counters moved directly by the source tables without a per-Person table: a Person has several rows, so a counter of people cannot be moved from one row without recounting the Person.
- Re-implementing the name policy in SQL: rejected. The search index already stores the policy's answer in the writers' own batch.
- A backfill run by the Worker's cron: not proposed, to add no runtime writer. It remains possible.

## Consequences

- Every watched write now also reads the Person's few rows by key. A change that moves a value writes two more rows. A rewrite of a Person's search unit writes up to eight more rows even when nothing changes.
- A broken trigger would fail the writer's batch. Recovery is dropping the triggers.
- D1 `meta.changes` includes the rows a trigger changes. No code may assert `meta.changes === 1` on a write to a watched table (SQL `changes()` is unaffected).
- The view and the triggers name `person`, `person_enrichment_state`, `person_search_sort`, `person_search_term` and `person_portrait_source`. A later rebuild of one of them by drop and rename fails while they exist, and a rename of the old table to another name silently repoints them to it. Such a migration must drop the `person_footer_*` triggers and the view first and recreate them after. `tests/person-footer-counts.mjs` checks this for migrations numbered after the footer counts file. Writing the rules into each trigger instead of the view would not avoid this (triggers break the same way) and would copy the definition into every trigger.
- The triggers on the two search index tables change the schema pin of the Person search parity pass (ADR 0270): a running or stored pass ends at the apply.
- The names depend on the Person search index of ADR 0270.

## Recovery and migration boundary

The schema is staged and applied by no deploy. Numbering it, applying it and running the backfill each need the owner. Removal is a forward migration dropping the triggers, the view and the two tables; no source data is changed. See the [runbook](../runbooks/person-footer-counts-apply.md).

## Evidence

- **Original decision:** AIR-1184 (owner: trigger aggregates, not counting passes).
- **Implementation:** the pull request that adds this record.
- **Dated verification:** local SQLite only (`tests/person-footer-counts.mjs`).
- **Uncertainty:** production D1 cost of the backfill and of the triggers is estimated, not measured.

## Follow-ups

This amends ADR 0302 (decision 2, «Люди» and «требуют твоего решения» rows) and its amendment 1.
