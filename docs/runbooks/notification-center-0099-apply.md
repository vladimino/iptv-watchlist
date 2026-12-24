# Notification Center stage 1 tables, migration 0099: apply plan (AIR-1068)

**Status: applied 24 Dec 2026 12:17 UTC ([evidence](../evidence/d1-migration/air-1069-0099-apply-2026-12-24.md)); do not re-apply.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 98 ([0098](person-key-claim-by-person-0098-apply.md)).
- File [`migrations/0099_notification_center.sql`](../../migrations/0099_notification_center.sql): SHA-256 `cef3cc2a260974677e889a82bde3bcbb5d5068d99deb0153931531af93af4761`, git blob `c687ce9dea4ac6f8fbc099c32ebb45378fb778cc`.
- Accountable Controller and execution actor: the AIR-1068 stream Controller (the Claude Code session that delivers the card) runs the apply after the owner GO; the owner accepts it.
- Operator: the existing window operator, `--window v98`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v98 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v98 --apply --through 99 --start 98 --confirm apply --manifest-sha256 <v98 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: five new empty STRICT tables and two indexes on one of them. No existing object changes and no table row other than `schema_contract` is written. No runtime code reads or writes the new objects, so old and new Workers behave the same before and after. No backfill, no pipeline pause and no quiet window. The cost is schema writes only.

## Readback

1. **Before:** `--status` shows version 98, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 99, verified chain, `objects` 7.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports (`bookmarkBefore`), the batch `rows_written` where reported, and the start and end times.

## Stop and recovery

Stop on a live version other than 98, an unverified chain, any of the seven names present, a digest mismatch or an ambiguous readback. The new objects are unused, so a landed apply needs no recovery action; a code rollback does not drop them and the version does not go back. A defect in the schema is fixed by a later numbered migration.

Offline proof: `tests/migration-0099-notification-center.mjs`, `tests/d1-migration-window-v98.mjs`.
