# AIR-996: frozen Personal rows inventory, 22 Dec 2026

**Verdict:** read-only observation and static code trace. No write, delete, flag, Task, Access or schema change. It is not a deletion GO.

**Used by:** [AIR-996](https://trello.com/c/gGJNCd75), [deletion plan](../../runbooks/personal-frozen-rows-deletion.md). Code: `main` at `c6fffc5`.

## Method

`SELECT` statements against production D1 `iptv` and R2 object listings through the Cloudflare API, 13:16-13:21 UTC. Readers were traced by reading source; no test was run.

## Observed state

- Schema 91. `personal_stage` A, B, C: `open`, generation 1 = flip generation 1. `ratings_domain_authority`: `d1` / `open`, generation 6965.
- No triggers on `ratings_view` or `ratings_document`.
- `ratings_view`: 4547 rows, `updated_at` from 2026-11-04T07:48:11.320Z to 2026-12-19T21:31:47.583Z.
- `ratings_document`: `letterboxd/facts/films/*` 2283 keys (2283 parts), `links.json` 1 key (3 parts), `watchlist.json` and the 10 slice 1 keys (1 part each). No other key group.
- R2: the six slice 1 keys exist; `letterboxd/facts/films/*` holds 467 objects. A full `letterboxd/` listing (476 objects) showed no `conflicts.json` or `scans/films-list.json`.
- Retained at 13:38 UTC: `links.json` 3 parts, `facts/films/*` 2283 rows, `personal_fact` 3954 rows. Deployed Worker version `5002cbeb-bedc-4b1e-b816-9b321828ad3b` (100%).

## Pins

Each D1 digest is SHA-256 of `JSON.stringify` of the result rows.

- Documents (13:38 UTC), 10 rows: `d5d0dd87a029ed33f1c50373682b0f77f53db079bd1f161a11e8cbf81eba0a6e`, from
  `SELECT key,part,etag,length(CAST(body AS BLOB)) AS bytes FROM ratings_document WHERE key IN (<the ten keys of the plan>) ORDER BY key,part`.
- View: `SELECT alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at FROM ratings_view ORDER BY alias_id`, 4547 rows: `c4064c22088826e14a78a3ff5da847b56fbf92e8234a7d2cdcec69840cc33f66`.

| R2 key | Size | ETag |
| --- | --- | --- |
| `letterboxd/diary/history.json` | 27373 | `f4b56a35c9666eb908357860ab21926f` |
| `letterboxd/diary/state.json` | 582 | `380a6fe40204193ab53e5c45f5d209b9` |
| `enrichment/removal-rating-lookups.json` | 2483 | `536f38150cd8fe3aa3f9988bdbb19ca5` |
| `letterboxd/facts/links.json` | 25548 | `66916c9fcfca214fe3f75a86d53d68fe` |
| `letterboxd/facts/scans/watchlist.json` | 2863 | `9b24527bb4c4de12d3ba9eead27cead0` |
| `letterboxd/facts/scans/watchlist.pending.json` | 101 | `53173752d755dcd4fdad2994e22c44c6` |

## Finding

The card states that runtime no longer depends on the frozen Personal keys. That is **not** true for D1 `scans/watchlist.json` (effect limited to the archive preview source status), D1 `links.json`, D1 `facts/films/*` or R2 `facts/films/*`: they still have live readers (listed in the deletion plan). Deleting them needs reader retirement first.

## Guard rehearsal

The SQL block of the deletion plan was run on in-memory SQLite with the five table definitions taken from the migrations and synthetic rows (production view aggregates replaced by the synthetic ones, same number types). Matching data committed and left `links.json`; a changed document etag, view rating or stage generation aborted on the `CHECK` constraint and deleted nothing. An earlier stand-in run missed that `actual_rating` is `REAL`, so its expected value was wrong and the guard would always have aborted.

The block was then run verbatim, pinned values included, as one `DB.batch` on a local workerd D1 (Miniflare) with the full migration chain, the ten pinned document etags and 4547 synthetic view rows that reproduce the pinned aggregates. Each case used a fresh database:

| Case | Result |
| --- | --- |
| Matching data | committed; changes 1, 1, 1, 10, 4547; `links.json`, `watchlist.json`, a film record and a near-name key stayed |
| Stage C held; Stage A generation moved; Ratings held | aborted on `CHECK`, nothing deleted |
| Document etag changed; extra part; document missing | aborted on `CHECK`, nothing deleted |
| One view rating changed; one view row added | aborted on `CHECK`, nothing deleted |
| Extra failing statement after both `DELETE`s | aborted, both deletes rolled back |

The script was a throwaway and is not committed. Local workerd is not the Cloudflare REST endpoint; for that transport see [AIR-603](air-603-d1-rest-batch-atomicity-scratch-2026-11-27.md).

## Limits

Static trace only, then an independent review that moved `watchlist.json` out of slice 1; the deletion was not rehearsed on a remote D1. Operator scripts were traced, not executed. No before-image was taken.
