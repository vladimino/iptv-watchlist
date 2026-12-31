# Catalog Enrichment Film membership retirement, migration 0127: apply plan (AIR-822)

**Status: not applied.** The apply needs its own owner GO under the [schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068). A merge or deploy does not run it. Present state is read live before any apply.

## Scope and pins

- Target: production D1 `iptv`. Predecessor: a complete, **applied and accepted** version 126 ([0126](person-display-name.md)). The registry records 0126 as applied with Controller acceptance not yet independently reviewed: **this migration does not merge until that acceptance is recorded.**
- File [`migrations/0127_retire_catalog_enrichment_film_scopes.sql`](../../migrations/0127_retire_catalog_enrichment_film_scopes.sql): SHA-256 `d7ed6670f7d8d8e9378cf8d3e9302f64a55d8bcca7fec5f323ac83e330e4b42f`, git blob `ec540a1d1e11fff3366aa6c3d00ccace616d6951`.
- Apply path: the named command of [Apply](#apply), the whole file in one attempt, never statement by statement. The shared window operator is not used (no window after v108).
- Execution actor: the coordinating session of the AIR-822 stream, after the owner GO; an explicit owner assignment of another actor replaces it.
- Accountable Controller: the Controller of that stream, who accepts the readback independently of the session that ran the apply.
- Risk class: destructive (one table with its rows, nine triggers).

## Expected write set

- Dropped: the table `catalog_enrichment_member` with all its rows, its indexes and the trigger `catalog_enrichment_member_released`.
- Dropped triggers: `catalog_enrichment_scope_enabled`, `catalog_enrichment_scope_inserted_enabled`, `catalog_enrichment_scope_disabled`, `catalog_enrichment_rated_admitted`, `discovery_enrichment_staged`, `discovery_enrichment_admitted`, `discovery_enrichment_loading`, `discovery_enrichment_settle`.
- Deleted rows: `enrichment_signal` with `kind='admitted'` and `state='staged'`.
- One existing row changes: `schema_contract` id 1 (`version` 126 to 127, `note`).
- Nothing else, no R2 object.

## Prerequisites ([ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) node D9)

The apply is part of D9, so all three are recorded in the GO, each with its evidence link. Any one missing is a stop.

1. **D6 accepted** (AIR-814): the universal flag was set and the catch-up pass exited.
2. **D8c accepted** (AIR-818): the EPG Film metadata input is retired and the owner accepted it.
3. **Old-version exclusion:** the live Worker deployment is at 100% on one version that contains the AIR-822 code with this migration (the merge without a membership read), and no nonterminal Catalog Enrichment Workflow instance is pinned to an older version that could still run. Read with `npx wrangler deployments status`, `npx wrangler workflows list` and `npx wrangler workflows instances list <name>`; record the version ids. An older instance is waited out, never terminated by this operation.

## Code order

The code of AIR-822 works on both sides of the apply: it reads no membership, and the Film merge deletes membership rows only while the table exists. Deploy that code first. Code older than AIR-822 reads the membership table and must not run after the apply: the code rollback floor is the AIR-822 release.

## Preflight (read-only)

Also check the SHA-256 of the file in the merged checkout and that the deployed Worker version contains AIR-822, and record the D1 Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

```sql
SELECT version FROM schema_contract WHERE id=1;                                   -- 126
SELECT state, universal_enabled FROM catalog_enrichment_control WHERE id=1;        -- active, 1
SELECT COUNT(*) FROM catalog_enrichment_state WHERE held=1;                        -- 0
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('catalog_enrichment_member_released','catalog_enrichment_scope_enabled','catalog_enrichment_scope_inserted_enabled','catalog_enrichment_scope_disabled','catalog_enrichment_rated_admitted','discovery_enrichment_staged','discovery_enrichment_admitted','discovery_enrichment_loading','discovery_enrichment_settle'); -- 9
SELECT type, name FROM sqlite_master WHERE instr(lower(sql),'catalog_enrichment_member')>0; -- the table, its index, its release trigger and the three scope-enable triggers only
SELECT state FROM discovery_transfer WHERE id=1;                                   -- not 'loading'
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('catalog_enrichment_film_present','catalog_enrichment_scope_fence_insert','catalog_enrichment_scope_fence_update','catalog_enrichment_scope_no_delete','catalog_enrichment_scope_activated_once','person_enrichment_admitted','person_enrichment_external_id','person_enrichment_redirect','person_enrichment_merge','person_enrichment_membership'); -- 10
```

## Before-image

Keep the output of these reads, and the Time Travel bookmark taken immediately before the apply, with the outcome record (not in the public repository):

```sql
SELECT film_id, scope, admitted_at, signal_key FROM catalog_enrichment_member ORDER BY film_id, scope;
SELECT * FROM enrichment_signal WHERE kind='admitted' AND state='staged' ORDER BY source, subject;
SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN ('catalog_enrichment_member','catalog_enrichment_member_by_scope','catalog_enrichment_member_released','catalog_enrichment_scope_enabled','catalog_enrichment_scope_inserted_enabled','catalog_enrichment_scope_disabled','catalog_enrichment_rated_admitted','discovery_enrichment_staged','discovery_enrichment_admitted','discovery_enrichment_loading','discovery_enrichment_settle');
```

## Apply

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0127_retire_catalog_enrichment_film_scopes.sql
```

One attempt. A failed, lost or ambiguous answer stops the operation: run the preflight again and report before any retry. No restore and no downgrade.

## Readback

```sql
SELECT version FROM schema_contract WHERE id=1;                                    -- 127
SELECT COUNT(*) FROM sqlite_master WHERE instr(lower(sql),'catalog_enrichment_member')>0; -- 0
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND (name='catalog_enrichment_rated_admitted' OR instr(name,'discovery_enrichment_')=1 OR name IN ('catalog_enrichment_scope_enabled','catalog_enrichment_scope_inserted_enabled','catalog_enrichment_scope_disabled')); -- 0
SELECT scope, activated, enabled FROM catalog_enrichment_scope ORDER BY scope;     -- unchanged, `person` included
SELECT COUNT(*) FROM enrichment_signal WHERE kind='admitted' AND state='staged';   -- 0
PRAGMA foreign_key_check;                                                          -- empty
SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ('catalog_enrichment_film_present','catalog_enrichment_scope_fence_insert','catalog_enrichment_scope_fence_update','catalog_enrichment_scope_no_delete','catalog_enrichment_scope_activated_once','person_enrichment_admitted','person_enrichment_external_id','person_enrichment_redirect','person_enrichment_merge','person_enrichment_membership'); -- 10
```

A lost response or unreadable readback is never read as not landed. Then update the [migration index](../../migrations/README.md) and add dated evidence.

## Stop and recovery

Stop on a live version other than 126, a failed preflight line or an ambiguous readback. The SQL guard aborts the whole batch. The version never goes back. Recovery is forward: a new numbered file recreates the objects from the before-image definitions and rows. Membership rows of Films merged away after the apply cannot be restored: their Film rows no longer exist. A Time Travel restore would also undo every later write of every domain and is not the routine rollback.

Offline proof: `tests/migration-0127-retire-catalog-enrichment-film-scopes.mjs`.
