# AIR-697 stored forecast on the Letterboxd member (2026-11-29 UTC)

Documentation impact: docs/reference/api/catalog.md, docs/evidence/d1-migration/air-697-title-localization-2026-11-29.md (chunk size corrected to 1500), this note and the evidence index.

`GET /api/enrichment/view` now copies, in the response only, the prediction and fingerprint stored under the verified `tmdb_<n>` spelling onto a Watchlist member keyed by its Letterboxd id when that member has no prediction of its own. `verifiedLetterboxdMovies` is one statement per chunk of 1500 ids and uses the same predicates as `catalogFilmIdentityBridge` plus the open retirement ledger and `canonical_identity`. A typed movie link that disagrees is refused. No key is moved and nothing is written.

The copy is the whole tuple (prediction, fingerprint, hash and impact facet) or nothing. A pointer without its fingerprint is not reused, and a member that already has its own forecast or fingerprint keeps it. The membership is `composeWatchlistRead`, so a member added after the sealed EPG publication is included. Case 1h covers that addition (`fresh:true`), the shared stale verdict, a partial pointer, an own forecast, a `canonical_identity` disagreement and an active retirement. Zero writes.

The title-read chunk is `TITLE_READ_CHUNK` = 1500, not 150. The earlier reference and evidence said 150. A route cohort of 1501 members is refused by the admission ledger (`admission_ledger_full`), so this slice does not claim a measured crossing of the 1500 boundary.

History (`GET /api/enrichment/history?filmId=`) already joins the identity bridge's storage ids. This slice does not change it. Production read-back of the three films after this change is not in this note.
