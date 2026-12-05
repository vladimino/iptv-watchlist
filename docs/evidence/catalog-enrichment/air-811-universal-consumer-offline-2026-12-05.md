# AIR-811: universal Film enrichment consumer, priority and catch-up control (offline)

5 Dec 2026, offline only: scratch SQLite files built from the active migration chain plus `migrations/staged/catalog-enrichment-universal.sql`, the real store, drain, plan and acknowledgement code, synthetic Films, an in-process upstream fake. No production read or write, no flag, no migration applied, no Scheduled Task.

Scope: ADR 0244 node D5a (decisions 4 to 9 for the code side). The run proves behaviour of the code against the staged schema; it proves nothing about live data.

## What the suite checks (`tests/catalog-enrichment-universal.mjs`)

| Area | Result |
| --- | --- |
| Staged objects | the `present` trigger fires; existing emitters still fire on the rebuilt inbox; inbox rows survive; unknown kind refused; flag default 0 and CHECK; catch-up CHECK (a NULL residual cannot close) and transition triggers |
| Capability | `absent`, off, on, paused, unavailable |
| Consumer | LID-only Film without `tmdb` claim or member consumed with no membership row; flag off, paused, lost lease and cleared flag at commit apply nothing; moot rule for redirects |
| Priority | all nine three-valued combinations; unknown stays `live`; stored cohort is not an input |
| Selection | one predicate for pick, wake and Monitor; addressed selection behind a larger backlog; every negative case |
| ADR 0232 reader | absent, malformed, unavailable, present with capture off, truncation |
| Drain | end to end with no scope or member; flag off idle; addressed first then work-conserving; rollback and recovery |
| Catch-up | keyset pages, seed, un-hold, reopen of a missing part, close, residual restart, witness, live tail, guards, bounded statements |
| Usable core | rules U1 to U8 |

## Defect found by the proof

The first staged catch-up CHECK allowed `closed_at` with a NULL `last_residual` (a CHECK on NULL passes). Fixed with `last_residual IS NOT NULL`, covered by a refusal test.

## Limits

Real D1 behaviour (batch atomicity, binding change counts) is assumed from the stand-in; `seedAhead` reports a count only when the binding does. Production activation, the staged apply, the flag and the first pass remain owner-gated and are not claimed.
