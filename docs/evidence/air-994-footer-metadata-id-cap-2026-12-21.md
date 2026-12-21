# AIR-994: footer legacy route 503 at 18,800 catalog rows (2026-12-21)

## Mechanism (proven locally)

`footerStatus` (src/enrichment.js) asks `CanonicalCatalogReader.catalogMetadataFromD1` for the identity of every id of `[report, catalog, watchlist, index]`
(`canonicalIdentityIds`: document keys plus `film.id`). The reader fails closed with `canonical_read_unavailable` above `TITLE_READ_MAX_FILMS` (20,000) unique ids; the footer maps it to HTTP 503.

Measured on the p17e fixture (18,800 Discovery rows, synthetic, no production read):

| Route | report | catalog | watchlist | index keys | unique ids asked | result |
|---|---|---|---|---|---|---|
| legacy (before) | 800 | 18,800 | 1,100 | 20,382 | 20,382 (19,206 are `tmdb_<n>`) | 503 |
| film_id (before) | 800 | 18,800 | 1,100 | 6,512 | 19,981 | 200 (19 off the cap) |

The legacy index is derived from the whole Personal collection plus catalog (20,382 keys); the film_id index lists only keys with a fact (6,512). Duplicates are not the cause: the union of report, catalog and watchlist is 19,900 distinct ids and the index adds 482 Personal keys, all distinct.

## Why the set is over-collected

The footer reads that metadata only through `catalogLidTmdb` (Letterboxd id to TMDB id, plus the `identityBlocked` veto). Every consumer resolves a `tmdb_<n>` id from the id itself (`footerIdentity`, `catalogMatchedTmdb`) and never reads its record; `catalogLidTmdb.add` ignores `tmdb_<n>` ids. A `tmdb_<n>` id contributes only the alias record of a Letterboxd id of its Film, and every Letterboxd id the blocks look up is itself asked and resolved by its own claim. So ~19,200 of the ids carried no information for the footer, and the ask grew with the catalog.

## Fix

`footerMetadataIds` asks for the non-`tmdb_<n>` ids only. `TITLE_READ_MAX_FILMS` and the p17e assertions are unchanged. Equivalence is tested in `tests/footer-memory.mjs`: `catalogLidTmdb` over every looked-up id is identical with the narrow and the full ask; 21,000 `tmdb_` ids ask the reader for nothing; footer blocks still equal the blocks of the whole documents.

After the fix (same fixture, local): legacy 200, `collection.total` 19,281 (equal to film_id), degraded none, writes 0.

## Production headroom (gap)

Read-only Worker log query (3 days, `canonical_read_unavailable`): only `mirror_fallback_activated` events (route `programme`); no event carries a footer id-set size or a footer 503. The real unique id count seen by the footer is therefore not measurable from existing logs; no number is claimed. The earlier real-catalogue figure in the reader comments is about 9.3k Films.

## Not resolved here

`tests/prediction-p17e-profile.mjs` still fails on the legacy route at 9,300 rows on `origin/main` (1,457 D1 invocations, limit 1,000; 2,405 at 18,800): the per-chunk invocation reduction is PR #1853 (AIR-983), not touched here.
