# AIR-720 Events C2: offline end-to-end rehearsal (9 December 2026)

**Scope.** Offline only. `tests/events-c2-rehearsal.mjs` runs over scratch SQLite with every real migration, an in-memory stand-in for the read-only R2 listing, the real history importer (`src/event-history-import.js`), the real shared publisher, the real authority marker (`src/event-authority.js`) and the real D1 reader. No R2 read, no production database, no flag, no Task, no migration apply and no switch was performed. The test is part of the core suite.

**Result.** Passed (`node tests/events-c2-rehearsal.mjs`; also green in `npm run test:all` of the delivering branch).

| Case | Proven |
| --- | --- |
| Full window | baseline and verification passes while legacy writers lawful, archive invisible and marker `r2`; final pass with nothing new, changed or absent; parity bound to that pass; `accepted`; one switch; marker `d1` generation 1; legacy precheck and a legacy fenced batch refuse; reader serves imported history (no `seq` on archive rows) then a live Event with `seq` |
| Late legacy write | a key written after the previous listing is found as new, the pass is unstable, acceptance is withheld until a clean repeat final pass and fresh parity |
| Nonterminal obligations | an open exception, an open removal-link candidate and an unassessed queue each block readiness |
| Parity | missing, failed, stale (another pass) or a legacy object changed behind the import never accept |
| Marker | a stripped marker is `event_authority_unavailable` and refuses even the legacy writer (fail closed); no binding is `not_installed` |
| Abort and lost reply | before the switch nothing visible changed and legacy writers stay lawful; after it the marker is terminal (a write back is refused) and a repeated switch leaves `d1`, generation 1 |

**Limits, stated plainly.** This proves the ordering and the refusal behaviour of the delivered code against doubles. It does not prove the in-flight lifetime of a production cron, `waitUntil`, request or Workflow step (not provable from the repository; the C2 plan observes quiescence instead, see [the runbook](../../runbooks/events-c2-switch.md)), nor D1 behaviour at production size. Per-family payload bounds rely on the inline bound and its explicit refusal (`event_inline_bound_exceeded`, nothing truncated) with the sealed staging of decision 7 still deferred, because the AIR-792 inventory found no admitted payload above it (largest 3,127 B raw).
