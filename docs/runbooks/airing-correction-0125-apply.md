# Apply migration 0125 (airing correction record and context)

**Status: not applied.** The Product Owner assigned number 0125 on 31 December 2026. The assignment, a merge and a deploy are not an apply: the apply needs its own owner operation approval. It follows the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, **applied and accepted** version 124 ([0124](v1-prediction-tables-retirement-0124-apply.md), applied 31 December 2026: [evidence](../evidence/d1-migration/air-893-0124-apply-2026-12-31.md)). The pull request of this file must not merge before its acceptance.
- File [`migrations/0125_airing_correction.sql`](../../migrations/0125_airing_correction.sql): SHA-256 `dcf9f6d0336cf9d56499b2c8e4c9c58af2b41862d746970a0dbde078b7758377`, git blob `96efc77378c344bc0f968f52a20ed845482a1ef2`.
- The guard, two new STRICT tables, one index, three triggers and the version raise. No existing object or row is touched. Apply the whole file as one batch; never statement by statement.
- Accountable Controller and execution actor: the Controller of the stream that delivers this file.
- Risk class: additive. The deployed code probes for both tables and does nothing while they are absent, so it may be deployed before the apply.

## Precheck (read only)

```sql
SELECT id, version FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE substr(lower(name),1,12)='airing_press' OR lower(name)='airing_context';
```

Expected: version 124; no row. Check the SHA-256 of the file in the merged checkout and the deployed Worker version, and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0125_airing_correction.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the precheck again and report before any retry. No restore and no downgrade.

## Readback (read only)

```sql
SELECT id, version, note FROM schema_contract;
SELECT type, name FROM sqlite_master WHERE tbl_name IN ('airing_press','airing_context') ORDER BY type, name;
SELECT (SELECT COUNT(*) FROM airing_press) AS airing_press, (SELECT COUNT(*) FROM airing_context) AS airing_context;
```

Expected: `version` 125; the two tables, the `airing_press` indexes and its three triggers; zero press rows. Context rows appear with the next natural EPG sync (log `airing_context_write`); do not start one for this. Record the bookmark and times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#airing-correction-record-and-context-migration-0125-not-applied) and add dated evidence.

## Recovery

A refused or failed batch leaves version 124 and all objects: find the cause first. After a successful apply a code revert leaves two unused tables; the context writer stops with the code.

Offline proof: `tests/migration-0125-airing-correction.mjs`, `tests/airing-context.mjs`.
