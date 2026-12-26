# Apply the footer Person counts (AIR-1184)

**Status: staged, not numbered, not applied, not approved.** Design: [ADR 0309](../adr/0309-footer-person-counts-are-trigger-maintained.md) (Proposed). Merge and deploy change nothing in D1: the footer shows no «Люди» block until both steps below are done.

## Before

1. ADR 0309 is Accepted and the owner assigned a migration number (0112 was free on 26 Dec 2026).
2. A follow-up PR adds `migrations/NNNN_person_footer_counts.sql`: the version guard, the statements of [`staged/person-footer-counts.sql`](../../migrations/staged/person-footer-counts.sql) unchanged, the version raise.
3. Predecessors: 0065, 0079 and 0092 applied, the Person search index built (`person_search_state`).
4. Owner GO for the apply and owner GO for the backfill (they may be one message that names both).

## Apply

Record the Time Travel bookmark, run the numbered file once as one batch (`npx wrangler d1 execute iptv --remote --file=…`), then read back: the new version, the view, two tables and 14 triggers (`SELECT type,name FROM sqlite_master WHERE name LIKE 'person\_footer%' ESCAPE '\'`). The apply writes one row. From this moment the triggers run on live writes.

## Backfill

```sh
node scripts/person-footer-counts.mjs status
node scripts/person-footer-counts.mjs backfill --confirm-go
```

500 Persons per page, one second between pages: about 520 pages for 260,620 ids, roughly 20 to 40 minutes (estimate). Estimated writes about 0.5 million rows, reads about 5 million, table size about 10 MB. It is safe to stop and run again. Stop on a D1 overload answer (`7429`), wait, resume; `--page=200 --pause-ms=3000` slows it. It may run while the drain works.

Done when `status` shows `ready: 1`. Then open the footer details and run `check`.

## Drift check and repair

```sh
node scripts/person-footer-counts.mjs check                 # read only: one scan of the flags, then keyset pages
node scripts/person-footer-counts.mjs repair --confirm-go   # separate owner GO
```

A clean check has every `totalsDrift` value 0 and `driftedPersons` 0 (a write that lands between two reads of the same check can show once). Repair rewrites only differing rows and recomputes the totals; the footer keeps showing numbers meanwhile. After a repair of triggers lost by a table rebuild, recreate the triggers first.

## Rollback

`UPDATE person_footer_totals SET ready=0` hides the numbers. To stop the triggers, a forward migration (separate GO) drops the `person_footer_*` triggers, the view and the two tables. No source row is changed.
