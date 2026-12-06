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

Not yet covered by dedicated cases: a crash between planning and publication of parts (the marker ordering is changed but not fault-injected), the reopen of an applicable `not_applicable` row through the real processor, the memberless hold to enforce upgrade through the processor, and a real-handover proof of an addressed obligation behind an ineligible head; the per-Film indexed occurrence lookup the review prefers is not built (the bounded multi-page read is). The Monitor policy, readiness, stale applicability, scope-trigger rollback, consume mode guards and multi-page completeness have dedicated cases. Real D1 behaviour (batch atomicity, binding change counts) is assumed from the stand-in; `seedAhead` reports a count only when the binding does. Production activation, the staged apply, the flag and the first pass remain owner-gated and are not claimed.
