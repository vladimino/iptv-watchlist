# AIR-996: fact records before slice 2, 23 Dec 2026

**Verdict:** read-only observation. Nothing was written or deleted; it is not a deletion GO.

**Used by:** [AIR-996](https://trello.com/c/gGJNCd75), [deletion plan, slice 2](../../runbooks/personal-frozen-rows-deletion.md#slice-2-the-fact-records-and-the-two-scan-and-link-documents).

## Pins (13:08 UTC)

- D1: 2287 rows, 2285 keys. SHA-256 of `JSON.stringify` of `SELECT key,part,etag,length(CAST(body AS BLOB)) AS bytes FROM ratings_document WHERE <the three key groups> ORDER BY key,part`: `70a6cabd5602fdba2aea280a1d534ea72705c76303d9175b98e1dccab840cc2e`. No other `ratings_document` key exists.
- R2: 467 objects under `letterboxd/facts/films/`, none elsewhere under `letterboxd/facts/`. SHA-256 of `JSON.stringify` of the `[key,size,etag]` triples in key order: `d2d93756227b5a71d11917f127775899580304104b35a651ae7e2561ded8772d`.

## Coverage of the records by the relational tables

Records were joined to Films by trusted, non-conflicting `film_external_id` claims (`letterboxd` or `tmdb`).

- D1 records: every one of the 1856 `ratingHistory` entries has a `personal_rating_history` row with the same observation id and kind; every record with a rating or a watched mark has the corresponding `personal_fact`. One current rating differs, and the relational one is newer (Diary).
- R2 records (an older copy): all 29 history entries present; six ratings differ, each superseded by a newer Diary rating; four records join no Film by their own links and their D1 counterparts, which carry the TMDB id, do.
- Six of 2266 Letterboxd ids in the documents have no `letterboxd` claim; each is paired with a TMDB id whose Film exists.

## Before-image

The exact D1 rows, the 467 objects and a Time Travel bookmark were packed into a private archive (518770 bytes, SHA-256 `fe250916c6c14dc52ddb59955b5f5e79950d563349aa8c630ba662eceac292b4`) delivered to the owner in chat. It is not stored in the repository.

## Limits

The join used a throwaway script. The listed operator scripts were found by a name search and not traced individually.
