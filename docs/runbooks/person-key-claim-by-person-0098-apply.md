# `person_key_claim` person index, migration 0098: apply plan (AIR-946)

**Status: applied 24 Dec 2026 10:13 UTC ([evidence](../evidence/d1-migration/air-946-0098-apply-2026-12-24.md)); do not re-apply.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 97 ([0097](discovery-archive-head-0097-apply.md)).
- File [`migrations/0098_person_key_claim_by_person.sql`](../../migrations/0098_person_key_claim_by_person.sql): SHA-256 `2b63f1be009ead3f1ef3a13928a6427e7409c537aa6b057bef371e179fcb5ee8`, git blob `a1cf0ecae610fc09657d35d4823be5765078a53e`.
- Accountable Controller and execution actor: the AIR-946 stream Controller (the Claude Code session that delivers the card) runs the apply after the owner GO; the owner accepts it.
- Operator: the existing window operator, `--window v97`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v97 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v97 --apply --through 98 --start 97 --confirm apply --manifest-sha256 <v97 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive with a bounded index build over a populated table. No table row other than `schema_contract` changes, and old and new Workers run the same SQL before and after.

- **Size.** `person_key_claim` held about 240 thousand rows when AIR-946 measured it; read the present count before the GO.
- **Build.** One pass over the table and one index entry per claim: about 240 thousand rows read and about 240 thousand index rows written, once. The batch holds the database writer while it builds, so concurrent writes wait or fail and follow their ordinary retry. The duration on D1 is not measured. No pipeline is paused and no quiet window is required; do not apply during a visible bulk Person operation.
- **Standing cost.** Every claim insert and delete also writes one index entry; the index adds storage.
- **Effect.** It removes the full table scan of the claim deletes (AIR-946 measured 219 million rows read in part of one day). The reduction in production is accepted only from the live metrics after the apply.

## Readback

1. **Before:** `--status` shows version 97, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 98, verified chain, `objects` 1.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports (`bookmarkBefore`), the batch `rows_written` where reported, and the start and end times.

## Stop and recovery

Stop on a live version other than 97, an unverified chain, the index present, a digest mismatch or an ambiguous readback. A code rollback does not drop the index; the version does not go back.

Offline proof: `tests/migration-0098-person-key-claim-by-person.mjs`, `tests/d1-migration-window-v97.mjs`.
