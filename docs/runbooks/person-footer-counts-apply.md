# Apply the footer Person counts (AIR-1184)

**Status: applied and backfilled 26 December 2026 ([evidence](../evidence/d1-migration/air-1184-0112-apply-backfill-2026-12-26.md)); do not re-apply.** The apply used the Cloudflare D1 query API instead of the command below, and the backfill pages were 500 then 2000; the text below is the plan as written before the apply. The drift check and repair, rollback and the last section stay in use. Design: [ADR 0309](../adr/0309-footer-person-counts-are-trigger-maintained.md) (Accepted). Merge and deploy change nothing in D1.

## Before

1. ADR 0309 is Accepted and the owner assigned number 0112.
2. The file is [`migrations/0112_person_footer_counts.sql`](../../migrations/0112_person_footer_counts.sql). Record its SHA-256 and git blob from the merged checkout.
3. Predecessor: a complete version 111 (0065, 0079, 0092 included), the Person search index built (`person_search_state`). Read `SELECT id,version FROM schema_contract` first; stop unless it is 1 and 111.
4. Owner GO for the apply and owner GO for the backfill (they may be one message that names both).
5. A running Person search parity pass does not have to end: the new triggers write only the footer tables, which its schema pin does not cover ([the schema pin](person-search-index-backfill.md#the-schema-pin-of-a-pass)). This holds only with a deployed Worker that has that form of the pin.

## Apply

Record the Time Travel bookmark, then run the numbered file once:

```sh
npx wrangler d1 execute iptv --remote --file=migrations/0112_person_footer_counts.sql
```

A remote `--file` runs through the D1 import path, and **the database does not answer other requests while it runs**. The file only creates objects and writes one row, so this should be seconds; choose a quiet moment. One attempt; on a failed or unclear answer read back before anything else.

Read back: version 112, and 16 objects (the view, two tables and 13 triggers):

```sql
SELECT type,name FROM sqlite_master WHERE name LIKE 'person\_footer%' ESCAPE '\' AND sql IS NOT NULL ORDER BY type,name;
```

From this moment the triggers run on live writes.

## Backfill

```sh
node scripts/person-footer-counts.mjs status
node scripts/person-footer-counts.mjs backfill --confirm-go
```

**Run only one backfill or repair at a time.** Two runners move the same cursor and can skip a page. 500 Persons per page, one second between pages: about 520 pages for 260,620 ids, roughly 20 to 40 minutes (estimate). Estimated writes about 0.5 million rows, reads about 5 million, table size about 10 MB. It is safe to stop and run again. Stop on a D1 overload answer (`7429`), wait, resume; `--page=200 --pause-ms=3000` slows it. It may run while the drain works.

Done when `status` shows `ready: 1`. Then open the footer details and run `check`.

## Drift check and repair

```sh
node scripts/person-footer-counts.mjs check                 # read only: one scan of the flags, then keyset pages
node scripts/person-footer-counts.mjs repair --confirm-go   # separate owner GO
```

A clean check has every `totalsDrift` value 0 and `driftedPersons` 0 (a write that lands between two reads of the same check can show once). Repair rewrites only differing rows and recomputes the totals; the footer keeps showing numbers meanwhile. After a repair of triggers lost by a table rebuild, recreate the triggers first.

## Rollback

`UPDATE person_footer_totals SET ready=0` hides the numbers. To stop the triggers, a forward migration (separate GO) drops the `person_footer_*` triggers, the view and the two tables. No source row is changed.

## Other operations that meet these triggers

- **Search index rollback** (`DELETE FROM person_search_term; DELETE FROM person_search_sort;`, [runbook](person-search-index-backfill.md)): every deleted name and sort row recomputes a Person, about half a million trigger runs in one batch. Its cost was not measured and it may exceed D1 limits. Drop `person_footer_term_delete` and `person_footer_sort_delete` first (and set `ready=0`); after the index is rebuilt, recreate them and run `repair`.
- **Rebuild of a watched table** (`person`, `person_enrichment_state`, `person_search_sort`, `person_search_term`, `person_portrait_source`): drop the triggers and the view first, recreate them after, then `repair`.
