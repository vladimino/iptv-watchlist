# Apply migration 0114 (owner settings)

**Status: applied 26 December 2026 21:15 UTC; do not re-apply** ([evidence](../evidence/d1-migration/air-1199-0114-apply-2026-12-26.md)). A second session confirmed the readback at 21:25 UTC; step 5 is pending. Production D1 was changed only under a separate owner GO for this operation ([delivery record](#delivery-record)). Merge and deploy never apply it. Migration 0113 had to be applied and accepted first ([rule](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)).

The steps below are kept as the record of the procedure. Before the apply the Worker behaves as before: the defaults apply and `/admin/settings` says that values cannot be changed yet. No deploy is needed after the apply.

1. Read `SELECT version FROM schema_contract`: it must be 113. The file refuses anything else and creates nothing.
2. Record the D1 Time Travel bookmark.
3. Apply `migrations/0114_owner_setting.sql` as one batch (the whole file).
4. Read back: `schema_contract.version` is 114; `SELECT COUNT(*) FROM owner_setting` and `FROM owner_setting_history` are 0.
5. Open `/admin/settings`: the − and + controls are present. Saving a value is a production write of its own.

Stop and report on any error; do not repeat an apply with an unknown outcome before reading the version. Recovery: the tables are inert while empty and a code rollback leaves them unused. Time Travel restores the whole database and is never used only to remove them.

## Delivery record

- **File, number, predecessor:** `migrations/0114_owner_setting.sql`, 114 after 113 ([0113, PR 2373](https://github.com/vladimino/iptv-watchlist/pull/2373), [apply card](https://trello.com/c/4QvKeuxD)). SHA-256 `dac2339b866e8e7fb7c329ce586248130c70e431c2d60fc70024941c787047a1`, git blob `bafcaaf956527c79ad7c1806509b4de1857306ed`; verify against the merged bytes before use.
- **Target:** D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`). Current schema readback: unavailable to the executor (no production access). 0113 is recorded as applied and independently read back on 26 December 2026 ([evidence](../evidence/d1-migration/air-1195-0113-apply-2026-12-26.md)); step 1 re-reads the version.
- **Class:** compatible additive (two empty tables, their triggers, one version step). Old code ignores the tables; new code runs without them.
- **Controller:** the coordinator session. **Execution actor:** to be named by the Controller.
- **Owner GO:** the coordinator reported on 26 December 2026 that the owner's picker answer which approved the page mockup also approves applying 0114 after the merge and after 0113. The executor has not seen the wording of the apply part; the Controller confirms it before applying. It covers this file and these pins only.
- **Result:** the Controller, which was also the execution actor, [confirmed the GO wording](https://github.com/vladimino/iptv-watchlist/pull/2384#issuecomment-8102715552) and applied the file once through the D1 query API (deviation from `wrangler --file`). Its own readback: version 114, 2 tables, 8 triggers, 0 and 0 rows ([evidence](../evidence/d1-migration/air-1199-0114-apply-2026-12-26.md)). The bullets above record the state before the apply.
