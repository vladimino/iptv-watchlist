# Person subscription table, migration 0105: apply plan (AIR-1134)

**Status: applied 25 December 2026 00:21 UTC** ([evidence](../evidence/d1-migration/air-1134-0105-apply-2026-12-25.md)); do not run it again. It needed its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present schema state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 104 ([0104](legacy-projector-retirement-0104-apply.md), AIR-1065). 0105 is not applied before 0104.
- File [`migrations/0105_person_subscription.sql`](../../migrations/0105_person_subscription.sql): SHA-256 `c15d00e8819b809234aec5b943c61eb16f092c408d78a9f33efd3f8428681a22`, git blob `24e802ed619e4a6a0b66185c942f489263c9c991`.
- Accountable Controller: the AIR-1134 stream Controller; the owner gives the GO and accepts the outcome.
- Operator: the existing window operator, `--window v104`, with the `D1_BACKFILL_*` variables. `--status` prints the digests the GO names.

```sh
node scripts/d1-migration-window-production.mjs --target iptv --window v104 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v104 --apply --through 105 --start 104 --confirm apply --manifest-sha256 <v104 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade.

## Compatibility, risk and cost

Compatible additive: one new empty STRICT table. No existing object changes and no table row other than `schema_contract` is written. Worker code that carries AIR-1135 probes for the table: without it the Person route answers `503`, the settings list two types and the pass skips the `person` kind; with it, and `NOTIFICATIONS` on, the route and the `person` setting exist from the deploy. Nothing changes in the feed until a subscription is created. No backfill, no pipeline pause and no quiet window. The cost is schema writes only. The Person bell UI is later work and likewise appears only while the table exists ([ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md), implementation step 7).

## Readback

1. **Before:** `--status` shows version 104, a verified chain, `facts.family.objects` 0, `filesPinned` true, decision `apply`.
2. **After:** version 105, verified chain, `objects` 1, decision `already_at_target`.
3. A lost response or unreadable readback is never read as not landed.
4. The outcome record keeps the pre-apply Time Travel bookmark the operator reports (`bookmarkBefore`), the batch `rows_written` where reported, and the start and end times. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 104, an unverified chain, an existing `person_subscription` object, a digest mismatch or an ambiguous readback. The SQL guard aborts the whole batch on a wrong version or predecessor shape. The version never goes back; the empty table can stay unused.

Offline proof: `tests/migration-0105-person-subscription.mjs`, `tests/d1-migration-window-v104.mjs`.
