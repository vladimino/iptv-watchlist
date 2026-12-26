# Apply migration 0114 (owner settings)

**Status: not applied.** Production D1 is changed only after a separate owner GO for this operation. Merge and deploy never apply it. Migration 0113 must be applied and accepted first ([rule](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)).

Before the apply the Worker behaves as before: the defaults apply and `/admin/settings` says that values cannot be changed yet. No deploy is needed after the apply.

1. Read `SELECT version FROM schema_contract`: it must be 113. The file refuses anything else and creates nothing.
2. Record the D1 Time Travel bookmark.
3. Apply `migrations/0114_owner_setting.sql` as one batch (the whole file).
4. Read back: `schema_contract.version` is 114; `SELECT COUNT(*) FROM owner_setting` and `FROM owner_setting_history` are 0.
5. Open `/admin/settings`: the «Изменить» buttons are present. Saving a value is a production write of its own.

Stop and report on any error; do not repeat an apply with an unknown outcome before reading the version. Recovery: the tables are inert while empty and a code rollback leaves them unused. Time Travel restores the whole database and is never used only to remove them.
