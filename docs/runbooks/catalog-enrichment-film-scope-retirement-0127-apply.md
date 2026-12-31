# Catalog Enrichment Film membership retirement, migration 0127: apply plan (AIR-822)

**Status: not applied.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, accepted version 126 ([0126](person-display-name.md)).
- File [`migrations/0127_retire_catalog_enrichment_film_scopes.sql`](../../migrations/0127_retire_catalog_enrichment_film_scopes.sql): SHA-256 `d7ed6670f7d8d8e9378cf8d3e9302f64a55d8bcca7fec5f323ac83e330e4b42f`, git blob `ec540a1d1e11fff3366aa6c3d00ccace616d6951`.
- **Apply path: to be fixed before the merge of this migration.** The shared window operator has no v126 window yet; the Controller names the operator or command and the executor in the GO. It must be one atomic batch with no retry.

## Code order

The code of AIR-822 works on both sides of the apply: it reads no membership, and the Film merge deletes membership rows only while the table exists. Deploy that code first. Code older than AIR-822 reads the membership table and must not run after the apply: the code rollback floor is the AIR-822 release.

## Preflight (read-only)

```sql
SELECT version FROM schema_contract WHERE id=1;                                   -- 126
SELECT state, universal_enabled FROM catalog_enrichment_control WHERE id=1;        -- active, 1
SELECT COUNT(*) FROM catalog_enrichment_state WHERE held=1;                        -- 0
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('catalog_enrichment_member_released','catalog_enrichment_scope_enabled','catalog_enrichment_scope_inserted_enabled','catalog_enrichment_scope_disabled','catalog_enrichment_rated_admitted','discovery_enrichment_staged','discovery_enrichment_admitted','discovery_enrichment_loading','discovery_enrichment_settle'); -- 9
SELECT type, name FROM sqlite_master WHERE instr(lower(sql),'catalog_enrichment_member')>0; -- the table, its index, its release trigger and the three scope-enable triggers only
SELECT state FROM discovery_transfer WHERE id=1;                                   -- not 'loading'
```

## Before-image

Keep the output of these reads, and the Time Travel bookmark taken immediately before the apply, with the outcome record (not in the public repository):

```sql
SELECT film_id, scope, admitted_at, signal_key FROM catalog_enrichment_member ORDER BY film_id, scope;
SELECT * FROM enrichment_signal WHERE kind='admitted' AND state='staged' ORDER BY source, subject;
SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN ('catalog_enrichment_member','catalog_enrichment_member_by_scope','catalog_enrichment_member_released','catalog_enrichment_scope_enabled','catalog_enrichment_scope_inserted_enabled','catalog_enrichment_scope_disabled','catalog_enrichment_rated_admitted','discovery_enrichment_staged','discovery_enrichment_admitted','discovery_enrichment_loading','discovery_enrichment_settle');
```

## Readback

```sql
SELECT version FROM schema_contract WHERE id=1;                                    -- 127
SELECT COUNT(*) FROM sqlite_master WHERE instr(lower(sql),'catalog_enrichment_member')>0; -- 0
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND (name='catalog_enrichment_rated_admitted' OR instr(name,'discovery_enrichment_')=1 OR name IN ('catalog_enrichment_scope_enabled','catalog_enrichment_scope_inserted_enabled','catalog_enrichment_scope_disabled')); -- 0
SELECT scope, activated, enabled FROM catalog_enrichment_scope ORDER BY scope;     -- unchanged, `person` included
SELECT COUNT(*) FROM enrichment_signal WHERE kind='admitted' AND state='staged';   -- 0
PRAGMA foreign_key_check;                                                          -- empty
```

A lost response or unreadable readback is never read as not landed. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 126, a failed preflight line or an ambiguous readback. The SQL guard aborts the whole batch. The version never goes back. Recovery is forward: a new numbered file recreates the objects from the before-image definitions and rows. A Time Travel restore would also undo every later write of every domain and is not the routine rollback.

Offline proof: `tests/migration-0127-retire-catalog-enrichment-film-scopes.mjs`.
