# AIR-772 stage 2 compatibility: offline proof of the probe-aware Producer chain and migration 0065 (2026-12-06 UTC)

Scope: offline only (sqlite D1 stand-in with the real migration chain). No production read or write, no migration applied, no flag, Scheduled Task or lease change. This note records what the repository tests assert; it contains no production measurement.

| Question | Test | Result |
| --- | --- | --- |
| Do the guard, the additive apply, the conservative backfill and the CHECKs hold, and does the backfill pass the 0023 triggers and the version chain? | `tests/migration-0065-producer-ledger.mjs` | Every guard refusal leaves the database unchanged; only the ledger trigger is a new object; `identity_restarts = recovery_attempts`; revision raised by one; epoch and old counter untouched; no downgrade; no second apply; full chain ends at the terminal version. |
| Are old, new, partial and unreadable schemas distinguished, and is old behaviour unchanged? | `tests/canonical-producer-ledger.mjs` | Three-state probe in the chain read (no extra statement); partial schemas and unreadable or malformed probes read `invalid`; `old` restarts through the old SQL and the old `stopRecovery`. |
| Is the baseline seeded as ADR 0238 3.1 states? | same | Claim and rebase seed `(generation, NULL, NULL)`; handoff and takeover seed `(generation, pass_no, U)` from the run row in the same UPDATE; no run row gives NULL, never zero. |
| Is the proof restart an atomic dual write, vetoed at 5 everywhere, with no sixth restart? | same | `recovery_attempts` and `identity_restarts` move in one UPDATE for five restarts; the sixth is held by the JavaScript predicate, `stopRecovery`, the SQL open predicate, the switch gate and the operator, even with `recovery_attempts` reset; the schema trigger refuses a sixth restart, an old-writer restart without the ledger, a jump of two, a non-restart increase and a decrease. |
| Atomicity and lost acknowledgement? | same | A stale revision fails the whole batch with neither counter moved; a committed restart whose acknowledgement is lost is not restarted again. |

Limitations: production schema text may differ from the migration file (see the AIR-603 note in the D1 schema reference); the migration guard and the probe match by names and fragments, and the preflight in the [runbook](../../runbooks/producer-progress-ledger-migration.md) records the live text before an apply. The decision 9 telemetry is a plan in that runbook; no measurement is claimed here.
