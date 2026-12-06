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

Not yet covered by dedicated cases: the memberless hold to enforce upgrade through the real processor; the carrying of the occurrence cursor across a REAL workflow handover through the run record (the cursor is proven within drain runs and returned in the result, the record field is not exercised end to end); the per-Film indexed occurrence lookup is not built, so a clean list longer than the page bound keeps its unlisted Films unknown. Fault injection covers the marker surviving a fault before row publication and recovery; stale anchor values, stale source-level not_applicable, first readiness versus refresh, converging redirects (direct, intermediate, converging) and a head longer than the page bound have dedicated cases. Real D1 behaviour (batch atomicity, binding change counts) is assumed from the stand-in; `seedAhead` reports a count only when the binding does. Production activation, the staged apply, the flag and the first pass remain owner-gated and are not claimed.
- **Typed absence is not derivable from stored facts.** The addressed selection feeds the canonical `usableCoreReadiness` with `unknown` for every NULL core field: ADR 0214 `film_metadata_field` stores no explicit-null provenance row (no writer produces one), so `typedAbsence` cannot be proved from authoritative evidence and is never inferred from a raw NULL or a terminal `complete_with_gaps` core. Consequence: a terminal-but-empty core with another core still due stays an obligation (covered by block B), and only a producer-persisted typed-absence fact would ever close it as `typed_absence`. That fact is future producer scope, not D5a.
