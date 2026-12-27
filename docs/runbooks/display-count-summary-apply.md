# Apply the display count summary (migration 0115)

**Status: applied** 2026-12-26 23:10 UTC (owner GO in the Controller session; Time Travel bookmark recorded before the apply; a second session read back version 115 and the table at 23:18:57 UTC). The first hourly write (00:09 UTC on 27 Dec) was skipped because the view index passed the 10 s source limit; the writer now allows 60 s. Design: [ADR 0315](../adr/0315-display-counts-come-from-one-stored-summary.md). File: [`migrations/0115_display_count_summary.sql`](../../migrations/0115_display_count_summary.sql), pins in the [registry](../../migrations/README.md). The owner assigned number 0115. Assignment, merge and deploy are not an apply GO and change nothing in D1.

Class: compatible additive (one empty STRICT table; no existing object or row changes).

## Before the apply

1. The file is merged and that commit is deployed (required post-merge jobs succeeded). Its SHA-256 and git blob match the registry.
2. 0114 is applied and accepted. `SELECT id,version FROM schema_contract` is the one row 1 and 114; stop otherwise.
3. `SELECT name FROM sqlite_master WHERE name='display_count_summary'` returns no row.
4. The footer UI that shows the stored numbers' as-of time and marks (`#footer-asof` in `public/status-footer.js` and `public/app.js`) is deployed. Stored numbers must not appear without their time.
5. The owner's GO for this apply.
6. Record the Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

No quiet window: nothing reads or writes the table before it exists.

## Apply

One attempt:

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0115_display_count_summary.sql
```

On a failed or unclear answer, read back before anything else. Do not retry blindly.

## Read back

A session other than the applying one reads `SELECT version FROM schema_contract WHERE id=1` (115) and the table definition, and records them with the time. After the next hourly tick, `SELECT count_group,computed_at,profile_version,counts_json FROM display_count_summary` shows the `catalogue` and `queue` rows and the log has a `display_counts` line with `written: true` for each. A `written: false` line names why; a group's readers keep computing on read until its row exists. The same tick's Monitor run must not log `prediction_census` with `caller: "monitorInputs"` beside `caller: "summary"`.

## Rollback

Forward only. Reverting the code restores computation on read; the table and its rows are then unused.
