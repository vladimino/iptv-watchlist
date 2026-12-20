# AIR-903: remaining GET `/api/enrichment/view` cost after the bound-members overlay

> Historical sample. See [evidence registry](../README.md) for context. Not a production authorization.

Read-only D1 Studio SELECTs against production `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`) on 20 December 2026, after Worker **1553** / `273e1c30` (includes the bound-members view overlay). No Worker write, no flag, no Stage flip. The Access GET times below are the same Worker.

## Probe (Europe/Madrid)

| GET | When | Result |
| --- | --- | --- |
| `/api/catalog/available` | 16:29:53 Madrid (15:29:53Z) | HTTP **200**, **12674 ms**, 16 films |
| `/api/enrichment/view` | 16:30:06 Madrid (15:30:06Z) | no HTTP, curl **20009 ms** cap |

The view GET had already stopped loading `epg/discovered-films.json` and `composeWatchlistRead`. It still timed out.

## Live generation 543 (`programme_run_id` `933bc87b-860d-4467-bff4-bd2c5ca7f158`)

| Fact | Count | How |
| --- | --- | --- |
| Sealed programme members | **387** | `published_epg_member` kind `programme` |
| Current Watchlist lids | **386** | `watchlist_member` of `watchlist_current` |
| Assigned discovery shows | **17356** / **7180** distinct films | `published_epg_show` `basis='discovery'` |
| Completed-read `catalogFilms` | **7180** | assigned films that are not sealed members |
| `ratings_view` rows | **4547**, all fact-bearing | `watched=1 OR rating_known=1 OR watchlist IS NOT NULL` (3953 watched, 3937 rated, 866 watchlist flag) |
| `overlayFactView` pages | **16** | `RATINGS_OVERLAY_PAGE=300` |

`GET /api/enrichment/view` called `loadJSON('programme.json')` → `PublishedEpg.readDocumentAt` → `readCompletedProgramme`: one assigned-show dump, then PK `IN` of those 7180 `catalogFilms` plus members and lids, then `overlayFactView` of 4547 aliases, then `projectItems` of extras, then `readAdmissionsById` of every overlay key (chunks of 80). That fan-out is the remaining 20 s. Finds already uses `readSealedDocumentAt` and does not materialize `catalogFilms`.

`rows_written` was 0 on every statement.

## Verdict

Stop the completed programme read on this GET. Overlay sealed members, published watchlist, current lids and verified movie TMDB holders of those lids (AIR-697 alias copy, still bounded by the current Watchlist, not `catalogFilms`). Keep `overlayFactView` facts. Do not `projectItems` extras. Genre SEARCH is the on-screen ids only. GET `/api/programme` stays the completed read.
