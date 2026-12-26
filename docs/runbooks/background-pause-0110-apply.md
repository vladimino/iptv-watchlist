# Apply migration 0110 (background pause)

**Status: applied 25 Dec 2026, schema accepted 26 Dec 2026 ([evidence](../evidence/d1-migration/schema-0108-0110-acceptance-2026-12-26.md)); do not re-apply.** The sections below are the plan as written for the apply.

Production D1 is changed only after a separate owner GO for this operation. Merge and deploy never apply it.

Before the apply the Worker behaves as before: nothing is paused, the Settings buttons of the new processes are off and the page says why. No Worker change or deploy is needed after the apply.

1. Read `SELECT version FROM schema_contract` — it must be 109. If it is lower, apply the earlier migrations by their own runbooks first; the file refuses anything else and creates nothing.
2. Record the D1 Time Travel bookmark.
3. Apply `migrations/0110_background_pause.sql` as one batch (the whole file).
4. Read back: `schema_contract.version` is 110; `SELECT COUNT(*) FROM background_pause` is 0.
5. Open the «Процессы» tab of `/admin` (`/admin?tab=processes`): the notice about migration 0110 is gone and the pause buttons are enabled. Clicking one is a production write of its own.

Stop and report on any error; do not repeat an apply with an unknown outcome before reading the version. Recovery: the table is inert while empty; a rollback of the Worker code leaves it unused. Time Travel restores the whole database and is never used only to remove this table.
