# AIR-983: legacy footer reads the Finds overlay authority once per request

21 Dec 2026 (UTC). Runtime change split from the nightly test repair ([air-983-nightly-repair-2026-12-21.md](air-983-nightly-repair-2026-12-21.md)). Sibling fix for the 503 at 18,800 rows: [AIR-994](https://trello.com/c/MJAVLSW7) (PR #1863); this change does not touch it.

## Cause

`overlayFindsRatings` (`src/worker.js`) walks the ids in chunks of `FINDS_RATINGS_IN` (80). Each `RatingsD1.viewItems` chunk repeated the ratings authority reads (`schema_contract`, `sqlite_master`, `ratings_domain_authority`) and the AIR-905 Stage A probe (`sqlite_master`, `personal_stage`); each `PredictionD1.projectItems` chunk repeated the prediction marker batch of three. Measured with `scripts/footer-memory-profile.mjs` (`--route legacy`, built bundle, synthetic fixtures): `b3219395` 1,160 invocations at 9,300 rows; `42f713ea` (AIR-905) added about 290 (two per chunk); the asserted bound of `tests/prediction-p17e-profile.mjs` is 1,000.

## Change

An optional per-loop `shared` object (default parameter; `viewItems.length` stays 3, `projectItems.length` 4) caches the authority verdict and the Stage A probe after the first chunk; `overlayFindsRatings` creates one per loop. Three files: `src/ratings-d1.js`, `src/prediction-d1.js`, `src/worker.js`.

| Legacy footer D1 invocations | 9,300 rows | 18,800 rows |
| --- | --- | --- |
| before (`f9a22d02`) | 1,453 | 2,391 |
| `viewItems` shared only | 742 | 1,126 |
| both | **599** | **873** |

`film_id` route unchanged (286 and 354). At 18,800 rows the legacy route still answers 503 (`canonical_read_unavailable`, a different cause, AIR-994).

## Proof

`tests/ratings-d1.mjs` and `tests/prediction-overlay-index.mjs` count prepared statements: the first chunk reads the marker (and Stage A probe), each later chunk costs only its own row reads, and a call without `shared` behaves as before. Related core tests pass locally (finds, footer-status-overlay, catalog-available-ratings-overlay, enrichment-view-bounded and others).

## Behaviour change and limits

Reads only; no write, CAS or fence path is touched. The cache lives in one overlay loop of one request and cannot leak across requests. A marker or Stage A flip in the middle of one overlay is no longer seen by the later chunks of that overlay (it is seen by the next request). Not measured in production.
