# Release facts: writer, backfill and rollback

Catalog Enrichment keeps `film_release` ([ADR 0321](../adr/0321-collections-are-derived-from-provenance-and-exclusions.md) decision 5, schema 120). It adds no flag, queue or cron and does not depend on migration 0121.

## What a deploy starts

No bulk run. The producer step gives a `release` row to every Film it plans (new Films, and existing Films that have other work) and stores the facts from the TMDB detail it already fetched. A row that got no answer is asked at the next hour. Existing Films with no other work get nothing until a catch-up pass.

## Recheck

| Stored facts | Next question |
| --- | --- |
| date passed and movie `Released`, or series `Returning Series` / `Ended` / `Canceled` | none |
| date ahead | the day after it, at most 7 days |
| date passed, not confirmed | 7 days |
| no date | 30 days |
| date more than 180 days old and not confirmed, or no date and a year before last year | 180 days |

Times are rounded up to the hour. The lane runs only when no other enrichment work is runnable, 10 rows at a time, so a long backlog delays it. A transport outcome postpones every due row by an hour; a 404 or unreadable answer backs that row off (1, 2, 4 ... 64 days). Removed Films and identity disagreements are postponed 7 days. A Film with no TMDB id left loses its stored facts; its row keeps a weekly check without a TMDB request, so a returning id is picked up (a movie id at once, when the Film is planned). A read never returns facts of an id the Film no longer holds.

## Backfill of existing Films (owner operation, not authorized by a deploy)

Reopen the universal catch-up with the existing operator ([Catalog Enrichment runbook](catalog-enrichment-producer.md), `--open-catchup` with the closed predecessor). Each page also seeds release rows: a Watchlist Film is due at once, every other Film is spread over 168 hours by its rowid. The pass also does its ordinary repair of missing parts.

Cost, estimated from the indexes and not measured in production, for about 23,000 Films:

- TMDB: at most one request per Film with a TMDB id (about 23,000; about 140 an hour over the week), plus rechecks of Films not confirmed released, whose number is unknown.
- D1 rows written: about 6 to 8 per Film (seed row and its two index entries, the facts row, the row update and its recheck index), about 150,000 to 200,000 once; a recheck writes about 4.

Stop it with the ordinary enrichment pause (control pause or the owner's «stop all»).

Readback (read only):

```sql
SELECT COUNT(*), SUM(release_date IS NULL), SUM(release_status IS NULL) FROM film_release;
SELECT COUNT(*), SUM(recheck_at IS NULL), MIN(recheck_at) FROM catalog_enrichment_state WHERE part='release';
```

## Code rollback

Release rows are `complete` with their own `recheck_at`. Older code selects only `due` and `deferred_repair` rows, so it ignores them and their `film_release` rows. One exception: if older code sees a TMDB id of a Film corrected, it resets every part row to `due`, including `release`, and would ask TMDB for that Film on every run without settling the row. Rolling forward settles it on the next step of that Film. While rolled back, the repair is this write, which needs its own owner approval:

```sql
UPDATE catalog_enrichment_state SET status='complete', reason=NULL, retry_at=NULL WHERE part='release' AND status<>'complete';
```
