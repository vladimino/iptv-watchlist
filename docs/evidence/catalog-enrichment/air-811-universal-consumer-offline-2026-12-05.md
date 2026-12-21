# AIR-811: universal Film enrichment consumer, priority and catch-up control (offline)

5 Dec 2026, offline only: scratch SQLite files built from the active migration chain plus `migrations/staged/catalog-enrichment-universal.sql`, the real store, drain, plan and acknowledgement code, synthetic Films, an in-process upstream fake. No production read or write, no flag, no migration applied, no Scheduled Task.

Scope: ADR 0244 node D5a (decisions 4 to 9 for the code side). The run proves behaviour of the code against the staged schema; it proves nothing about live data.

## What the suite checks (`tests/catalog-enrichment-universal.mjs`)

| Area | Result |
| --- | --- |
| Staged objects | the `present` trigger fires; existing emitters still fire on the rebuilt inbox; inbox rows survive; unknown kind refused; flag default 0 and CHECK; catch-up CHECK (a NULL residual cannot close) and transition triggers |
| Capability | `absent`, `present`, `malformed` (partial) and `unavailable` are distinct; unknown never selects legacy |
| Consumer | LID-only Film without `tmdb` claim or member consumed with no membership row; flag off, paused, lost lease and cleared flag at commit apply nothing; moot rule for redirects |
| Priority | all nine three-valued combinations; unknown stays `live`; stored cohort is not an input |
| Selection | one predicate for pick, wake and Monitor; addressed selection behind a larger backlog; every negative case |
| ADR 0232 reader | absent, malformed, unavailable, present with capture off, keyset paging, redirect chain, cycle and missing survivor unresolved, `complete` only when whole |
| Drain | end to end with no scope or member; flag off idle; addressed first then work-conserving; rollback and recovery |
| Catch-up | keyset pages, seed, un-hold, reopen, residual of marked / missing-part / held rows, restart after the pause, close only after the processor created the parts, witness, live tail, guards, bounded statements |
| Usable core | rules U1 to U8 |

## Defect found by the proof

The first staged catch-up CHECK allowed `closed_at` with a NULL `last_residual` (a CHECK on NULL passes). Fixed with `last_residual IS NOT NULL`, covered by a refusal test.

## Limits

Proven in `tests/catalog-enrichment-universal.mjs` (offline, real reader and drain over scratch SQLite):
- **Typed source absence** comes from the evidence the producer already persists, no new table or producer scope: each settled core row carries `coverage:{anchorDigest, absent:[field]}` in its `film_json`. The addressed adapter treats a raw NULL as typed absence only when every applicable core source (the sources of the CURRENT anchors, recomputed with `computeAnchors`) settled terminally under the CURRENT anchor digest and reported that field `absent`; a missing, stale (other digest), partial, unsupported or unreadable note stays `unknown`, and a raw NULL alone is never absence. Tested through the real adapter (`dueFilms`) with truthful absence, stale digest, no note and partial coverage.
- **Candidate-specific occurrence lookup** (`readOccurrencesFor`) is one statement and one traversal of the pending set (the `watchlist_discovery_ack_due` index, the unique trusted-claim index and the redirect primary key; the query plan is asserted: no scan of claims, redirects or Films), about P x (1 + hops) indexed probes for P pending lids and nothing proportional to the candidate count. It runs only when the bounded read of the list was incomplete, at most once per drain iteration. Measured fixture: 1500 pending lids (200 redirected) read through the real reader: positives beyond the bounded pages are found, absence is proven only with nothing unresolved and an INSTALLED baseline, and ordinary Films progress in the background beside the oversized clean list.
- **Completeness is never assumed:** more than 500 candidates are not silently complete (the omitted ones make the verdict incomplete), and a MISSING baseline (`baseline='missing'`) is not proof of absence for either the candidate lookup or the whole-list read.

- **Real handover:** `tests/catalog-enrichment-workflow.mjs` runs the real workflow over a long clean list served by the registered reader: the predecessor records the forward cursor in the run record (`casRunRecord`) and the successor's FIRST read starts at it (`readRunRecord`), not at the head; reverting the readback fails the case.
- **Memberless hold to enforce:** `tests/catalog-enrichment-producer.mjs` repeats the mandatory regression in universal mode with no member and no enabled scope: the deferred upgrade signal is justified by the universal predicate, held under `hold`, consumed after `enforce`, and the Russian value replaces the English one.
- **Deferred-only occurrences** park without spinning and read the list once per run.

Remaining limits, not proven here:
- The candidate lookup walks the whole pending set once per call; its cost is linear in the pending backlog and has been measured only at the fixture size above (1500 pending lids, query plan asserted), not on production volume. No production read was made.
- The acknowledgement objects come from the frozen held DDL (0058, 0059) applied to the current chain without their version guards; a numbered migration of those objects is a separate owner-gated step.
