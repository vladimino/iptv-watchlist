# Person name check storage, migration 0108: apply plan (AIR-1115, AIR-1116)

**Status: not applied; the owner assigned number 0108 on 25 Dec 2026 ([decision](https://github.com/vladimino/iptv-watchlist/pull/2247#issuecomment-8064316415)); that is not an apply GO.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`). Predecessor: a complete, accepted version 107 ([0107](enrichment-signal-pending-0107-apply.md)).
- File [`migrations/0108_person_name_check.sql`](../../migrations/0108_person_name_check.sql): SHA-256 `49a0d296900817d7d67ac123cc88bb60bf15db3cf380a0326f2007a77afcabf5`, git blob `bad43e53cf0d2f9ae3f565c773e61df4a2dc55f2`.
- Accountable Controller: the lead session of the ADR 0296 stream. It asks the owner for the apply GO, hands the apply to the Executor, reads the result back independently and records acceptance.
- Execution actor: the AIR-1116 Executor session named by that Controller, not the Controller itself. It runs the operator once.
- Operator: the existing window operator, `--window v107`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v107 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v107 --apply --through 108 --start 107 --confirm apply --manifest-sha256 <v107 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Predecessor state

On 25 Dec 2026 a read-only query of production, from a session other than the one that applied 0107, read version 107, the index `enrichment_signal_pending`, the no-downgrade trigger and neither new table name. The [0107 evidence](../evidence/d1-migration/air-946-0107-apply-2026-12-25.md) records the apply and the readback by the applying session; no separate acceptance record was found. The owner does not treat the pending acceptance of 0107 as a blocker for the numbered merge ([decision](https://github.com/vladimino/iptv-watchlist/pull/2247#issuecomment-8064316415)); that acceptance stays open, and the apply of 0108 still requires an accepted version 107.

## Compatibility, risk and cost

Risk class: **compatible additive**. Two new empty STRICT tables; no table row other than `schema_contract` is written, so the cost does not depend on data size. No pipeline pause, no quiet window, no flag change.

| Code | Schema 107 (before) | Schema 108 (after) |
| --- | --- | --- |
| Before [AIR-1117](https://trello.com/c/ycume72W) | Unaffected | Does not name the tables |
| With AIR-1117, `PERSON_NAME_CHECK` off (delivered state) | No name check runs | No name check runs |
| With AIR-1117, flag on | The pass treats a missing `person_name_check` table as absent | The pass can store verdicts; turning it on is a separate owner operation |

No existing table, index or trigger changes, so other streams' readers and writers are unaffected.

## Acceptance

1. **Before:** `--status` shows version 107, a verified chain, `facts.family.objects` 0, `filesPinned` true, decision `apply`.
2. **After:** version 108, verified chain, `objects` 2, decision `already_at_target`.
3. **Independent readback** by the Controller: `schema_contract` version 108, both tables present in `sqlite_master` and empty.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports, the batch `rows_written` where reported, and the start and end times. Then update the [migration index](../../migrations/README.md), add dated evidence and close AIR-1116.

## Stop and recovery

Stop on a live version other than 107, an unverified chain, an existing object of either name, a digest mismatch or an ambiguous readback. The SQL guard aborts the whole batch on a wrong version or predecessor shape. A lost response or unreadable readback is never read as not landed: read the state, do not retry. The version never goes back. A code rollback leaves the empty tables in place, which is harmless; removing them would need a new numbered migration.

Offline proof: `tests/migration-0108-person-name-check.mjs`, `tests/d1-migration-window-v107.mjs`.
