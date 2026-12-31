# Apply migration 0125 (airing correction record, intent and context)

**Status: applied on 31 December 2026 (14:27 UTC, schema 125). Do not re-run.** [Apply evidence](../evidence/d1-migration/air-1318-0125-apply-2026-12-31.md): one attempt through the D1 `/query` API instead of the `wrangler` command below. Accepted by the Product Owner on 31 December 2026. The first context write of a natural EPG sync is not yet observed. The sections below are the plan as approved. The apply followed the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068).

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, **applied and accepted** version 124 ([0124](v1-prediction-tables-retirement-0124-apply.md), applied 31 December 2026: [evidence](../evidence/d1-migration/air-893-0124-apply-2026-12-31.md)). The owner accepted 0124 on 31 December 2026 after a live read showing schema 124; the precheck below still reads the version again.
- File [`migrations/0125_airing_correction.sql`](../../migrations/0125_airing_correction.sql): SHA-256 `cbd5824d15aea49215c7aca1f27474af53ba7c0477b9b9bef069527213196bdf`, git blob `cb18447d9df35437f68763cdb36607e10c78509c`.
- The guard, three new STRICT tables, two indexes, six triggers and the version raise (expected write set below). Apply the whole file as one batch; never statement by statement.
- Execution actor: the coordinating Claude Code session of the AIR-1318 delivery stream, after the owner GO; an explicit owner assignment of another actor replaces it.
- Accountable Controller: the Controller of that stream, who accepts the readback independently of the session that ran the apply.
- Risk class: additive. The deployed code probes for all three tables and does nothing while they are absent, so it may be deployed before the apply.

## Expected write set

- New tables, empty: `airing_press`, `airing_press_intent`, `airing_context`.
- New indexes: `airing_press_by_end`, `airing_press_intent_by_airing`, and the automatic indexes of `airing_press` (`request_id`, `undoes_seq`).
- New triggers: `airing_press_no_update`, `airing_press_no_delete`, `airing_press_no_replace`, `airing_press_intent_no_update`, `airing_press_intent_no_delete`, `airing_press_intent_no_replace`.
- One existing row changes: `schema_contract` id 1 (`version` 124 to 125, `note`).
- Nothing else: no other object or row is created, changed or deleted, no R2 object.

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
SELECT type, name FROM sqlite_master WHERE tbl_name IN ('airing_press','airing_press_intent','airing_context') ORDER BY type, name;
SELECT (SELECT COUNT(*) FROM airing_press) AS airing_press, (SELECT COUNT(*) FROM airing_press_intent) AS airing_press_intent, (SELECT COUNT(*) FROM airing_context) AS airing_context;
```

Expected: `version` 125; the three tables, the indexes and triggers of the write set; zero press and intent rows. Context rows appear with the next natural EPG sync (log `airing_context_write`); do not start one for this. Record the bookmark and times, then update the [migration index](../../migrations/README.md), the [schema page](../reference/data/d1-schema.md#airing-correction-record-and-context-migration-0125-applied-31-dec-2026) and add dated evidence.

## Recovery

A refused or failed batch leaves version 124 and all objects: find the cause first. After a successful apply a code revert leaves three unused tables; the context writer stops with the code.

Offline proof: `tests/migration-0125-airing-correction.mjs`, `tests/airing-context.mjs`.
