# Personal Stage C schema, migrations 0089 and 0090: applied 21 Dec 2026 (AIR-913)

**Status: applied; do not re-apply.** The Product Owner assigned 0089 and 0090 on 21 Dec 2026. This page is the historical apply plan and authorizes no production write. The apply record is in the [AIR-913 card comments](https://trello.com/c/HrmByKKq):

| Migration | Owner GO (Madrid) | Apply (UTC) | Readback (UTC) |
| --- | --- | --- | --- |
| 0089 | 21 Dec 2026 02:19 | 01:19:54 | 01:20:04, schema 89, `working_json` present |
| 0090 | 21 Dec 2026 02:22 | 01:23:26 | 01:23:29, schema 90, candidates table present, 0 rows |

The sections below keep the wording of the plan written before the apply. Present schema state is read live.

Work item: [AIR-913](https://trello.com/c/HrmByKKq). Contract: [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md), Accepted. Predecessor of 0089: migration 0088, applied to production D1 and independently Controller-accepted on 20 Dec 2026 at 20:58:34 UTC. Predecessor of 0090: migration 0089. Apply 0090 only after 0089 is applied and accepted, unless a later owner GO names a coordinated window that includes both files.

## What the package is

[`0089_personal_sync_run_working.sql`](../../migrations/0089_personal_sync_run_working.sql) is the numbered admission of [`staged/personal-sync-run-working.sql`](../../migrations/staged/personal-sync-run-working.sql) (comments removed, byte for byte). It follows a complete version 88 and refuses anything else before the column is added. It adds nullable `personal_sync_run.working_json` and raises the version to 89. It writes no row.

[`0090_personal_import_chunk_candidates.sql`](../../migrations/0090_personal_import_chunk_candidates.sql) is the numbered admission of [`staged/personal-import-chunk-candidates.sql`](../../migrations/staged/personal-import-chunk-candidates.sql) (comments removed, byte for byte). It follows a complete version 89, requires `working_json` present, and refuses anything else before the table is created. It adds empty STRICT `personal_import_chunk_candidates` and raises the version to 90. It writes no row.

Both are compatible additive. No quiet window. A code rollback does not drop the column or the table. Until each object exists, the matching C-open write fails closed and does not write the fenced document.

## Pins

| Item | 0089 | 0090 |
| --- | --- | --- |
| File | `migrations/0089_personal_sync_run_working.sql` | `migrations/0090_personal_import_chunk_candidates.sql` |
| SHA-256 | `39d313c0e40359a993b16d5e1bf1743084bb770f007aa280fb98a928bd40d444` | `135cf8417f7a29cdefe2c22370b563ddf66a5fc87c8e88300cb7b5d7c04d6a20` |
| git blob | `77f9f9767f9e530630494f0d58d54537b9feedd5` | `37d38e0ecac07a3baf858d693498be182d9ea39e` |
| Window | `--window v88` | `--window v89` |
| Reference | `scripts/d1-migration-window-v88-reference.json` | `scripts/d1-migration-window-v89-reference.json` |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` | same |

The operator SHA-256 and each manifest digest change with any operator or reference edit. Derive them at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('v88',o.v88ManifestSha256(),'v89',o.v89ManifestSha256(),'operator',o.operatorSha256()))"
```

## Command (historical; already run)

`--status` writes nothing. `--apply` is not authorized until the owner GO names the checkout, the digests, and the exact start and through versions. Apply one window at a time.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v88 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v88 --apply --through 89 --start 88 --confirm apply --manifest-sha256 <v88 manifest digest> --operator-sha256 <operator digest>
node scripts/d1-migration-window-production.mjs --target iptv --window v89 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v89 --apply --through 90 --start 89 --confirm apply --manifest-sha256 <v89 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch per file. No retry, restore or downgrade. A partial predecessor is `partial_schema` and writes nothing.

## Readback plan

1. **Before 0089 (live, same session as the apply):** schema version 88, one contract row, verified v88 chain, `working_json` absent. The sync-run row count is a fact. The 21 Dec 2026 delivery L0 read schema 88, `working_json` absent, `personal_import_chunk_candidates` absent, and one `personal_sync_run` row. That observation is not the live predecessor of a later apply.
2. **After 0089:** version 89, `working_json` present, no filled `working_json`, sync-run row count preserved.
3. **Before 0090:** version 89, `working_json` present, candidates table absent.
4. **After 0090:** version 90, candidates table present and empty, `working_json` still present.
5. A lost response, transport error or unreadable readback is never read as not landed. The operator makes no second batch.

## Out of scope

No Stage flip, no import, no producer run, no flag, Task, Access, R2 or Cloudflare setting change. Numbered delivery does not apply either file.

Offline proof: `tests/migration-0089-personal-sync-run-working.mjs`, `tests/migration-0090-personal-import-chunk-candidates.mjs`, `tests/d1-migration-window-v88.mjs`, `tests/d1-migration-window-v89.mjs`.
