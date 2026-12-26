# Apply the display count summary (number 0115)

**Status: not applied, not yet in the numbered chain.** Design: [ADR 0315](../adr/0315-display-counts-come-from-one-stored-summary.md). Carrier: [`migrations/staged/display-count-summary.sql`](../../migrations/staged/display-count-summary.sql). The owner assigned number 0115. Assignment, merge and deploy are not an apply GO and change nothing in D1.

Class: compatible additive (one empty STRICT table; no existing object or row changes).

## Number the file

Once 0114 is in the chain, add `migrations/0115_display_count_summary.sql`, the same way as the other numbered files:

1. A guard that refuses anything but a complete version 114: one `schema_contract` row at 114, the `schema_contract_no_downgrade` trigger, the `owner_setting` table and no `display_count_summary` object.
2. The carrier's statements, unchanged.
3. The bump of `schema_contract` from 114 to 115.

Add it to the [migration registry](../../migrations/README.md) with its SHA-256 and git blob, with an offline test of the refusals.

## Before the apply

1. The numbered file is merged and that commit is deployed (required post-merge jobs succeeded).
2. 0114 is applied and accepted. `SELECT id,version FROM schema_contract` is the one row 1 and 114; stop otherwise.
3. `SELECT name FROM sqlite_master WHERE name='display_count_summary'` returns no row.
4. The owner's GO for this apply.
5. Record the Time Travel bookmark (`npx wrangler d1 time-travel info iptv`).

No quiet window: nothing reads or writes the table before it exists.

## Apply

One attempt:

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0115_display_count_summary.sql
```

On a failed or unclear answer, read back before anything else. Do not retry blindly.

## Read back

A session other than the applying one reads `SELECT version FROM schema_contract WHERE id=1` (115) and the table definition, and records them with the time. After the next hourly tick, `SELECT count_group,computed_at,profile_version,counts_json FROM display_count_summary` shows the `catalogue` row and the log has a `display_counts` line with `written: true`. A `written: false` line names why; the footer keeps computing on read until a row exists.

## Rollback

Forward only. Reverting the code restores computation on read; the table and its rows are then unused.
