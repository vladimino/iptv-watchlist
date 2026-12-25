# Airing history table, migration 0106: apply plan (AIR-1132)

**Status: applied 25 December 2026 05:05 UTC; do not re-apply** ([evidence](../evidence/d1-migration/air-1132-0106-apply-and-backfill-2026-12-25.md)). Natural acceptance (step 5 of the readback) is pending. The text below is the plan as approved. Present schema state is read live.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 105 ([0105](person-subscription-0105-apply.md), AIR-1134).
- File [`migrations/0106_airing_history.sql`](../../migrations/0106_airing_history.sql): SHA-256 `bfd456200bd29dc249661ea8908f4775a94a88673b97128066032954a9c6c6ae`, git blob `8934594a7f15e4d2b02a03798f3cd3cf8f2fec41`.
- Accountable Controller: the AIR-1132 stream Controller; the owner gives the GO and accepts the outcome.
- Operator: the existing window operator, `--window v105`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v105 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v105 --apply --through 106 --start 105 --confirm apply --manifest-sha256 <v105 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: one new empty table and two indexes; no existing object changes and no table row other than `schema_contract` is written. The deployed publisher probes for the table: once it exists, the next pointer publication adds one set-based statement to the publish batch ([schema contract](../reference/data/d1-schema.md#airing-history-migration-0106)), and a failure of that statement is retried without it. No backfill, no pipeline pause and no quiet window.

## Readback

1. **Before:** `--status` shows version 105, a verified chain, `facts.family.objects` 0, `filesPinned` true, decision `apply`.
2. **After:** version 106, verified chain, `objects` 3, decision `already_at_target`.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports, the batch `rows_written` where reported, and the start and end times. Then update the [migration index](../../migrations/README.md) and add dated evidence.
5. **Natural acceptance:** after the next pointer publications, the Worker log shows `airing_history_capture` (with `commitMs`) and no `airing_history_capture_missed`; compare `commitMs` with the publications before the apply and read the row count.

## Stop and recovery

Stop on a live version other than 105, an unverified chain, an existing object of one of the three names, a digest mismatch or an ambiguous readback. The SQL guard aborts the whole batch on a wrong version or predecessor shape. The version never goes back. A code revert stops the capture and leaves the table.

Offline proof: `tests/migration-0106-airing-history.mjs`, `tests/d1-migration-window-v105.mjs`, `tests/airing-history.mjs`.
