# AIR-1231: TMDB collection backfill, 28 December 2026

- Approval: Product Owner GO in the coordinator session.
- Switch: `PREDICTION_COLLECTION_BACKFILL` was set as a Worker secret by the coordinator and deleted afterwards. The Worker had 31 bindings before and after.
- Run: instances of `iptv-prediction-executor` with `{task: 'collections'}`, page size 200 Films, later 150.
- Readback: `film_tmdb_collection` holds 16,354 rows, 3,347 of them with a series. 2 Films with a trusted TMDB id were left unfilled.
- Anomaly: one instance stopped after 182 Films reporting `background_paused` although no pause row existed. The executor then reported an unreadable pause under that name. The cause of the failed read is **not verified**; a per-invocation subrequest limit is a possibility. AIR-1246 reports it as `pause_unreadable`, bounds a page to 100 Films and reads the pause every 20 Films.

This record is the coordinator's account; the session that wrote it did not read production.
