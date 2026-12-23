# AIR-996: slice 1 deletion of frozen Personal rows, 23 Dec 2026

**Verdict:** executed and read back. Slice 1 of the [deletion plan](../../runbooks/personal-frozen-rows-deletion.md) is gone from production; the retained data listed below is unchanged.

**Used by:** [AIR-996](https://trello.com/c/gGJNCd75). Follows the [inventory and pins of 22 Dec](air-996-personal-frozen-rows-inventory-2026-12-22.md).

## Authorization

The Product Owner answered the explicit slice 1 question in the working chat on 23 December 2026: delete the ten `ratings_document` keys and every `ratings_view` row in production D1 and the six R2 objects, with the pinned digests, accepting that the operator scripts listed in the plan lose their input.

## Before

- 11:33 UTC, `SELECT` and R2 reads only: document digest `d5d0dd87…`, view digest `c4064c22…` and the six ETags equal to the pins; stages A, B, C `open` at generation 1 = flip; Ratings `d1`/`open`; no trigger on either table.
- Before-image: the exact rows, the six objects with their headers, the table definitions and a D1 Time Travel bookmark, delivered as a private archive to the owner in chat (87770 bytes, SHA-256 `0f4836bfe48d1f6b92f63310cf20ce2db6ca82015fb71b0e05d870919360ac88`). It is not stored in the repository.
- The frozen removal queue held no open Events legacy-link candidate (none of its entries is marked `legacy`). Its four `pending` entries are `rated` in `personal_removal_lookup`; two `rated` entries have no row there and their rating 3.5 is present in `personal_fact`.

## Execution

- The plan's SQL block, five statements by `splitStatements`, sent once as one batch with `createD1Adapter(...).executeRendered`; database name and UUID read back first. Succeeded at 11:35:24 UTC.
- R2: six exact keys, each ETag re-checked, deleted one by one (11:35:35–11:35:38 UTC), each confirmed absent.

## Readback

- Ten documents: 0. `ratings_view`: 0 rows. Six R2 objects: absent.
- Unchanged against the baseline taken before the batch: 2287 retained `ratings_document` rows (`links.json`, `scans/watchlist.json`, `facts/films/*`), `personal_fact` 3968, stage and Ratings markers, 467 R2 objects under `letterboxd/facts/films/`.
- Worker logs from 11:35 to 11:36 UTC: no error event; sampled footer status requests answered 200.

## Deviations from the plan

- Execution step 1: the deployed Worker version was not read (the deployments API answered 403). Instead, the last successful `main` deploy seen ([run 51318431274](https://github.com/vladimino/iptv-watchlist/actions/runs/51318431274), `3466f3e8`) contains `4febb5e` and `3235ef0f`.
- Execution step 3: no HTTP sample of a Film page, Finds or footer counts was taken.
- Execution step 7: the readback was run by the same session that deleted, with the same throwaway script, not independently.

## Limits

No before and after sample of a Film page, Finds or footer counts over HTTP was taken: the session has no Access login. The log window is about one minute. The export and deletion script was a throwaway and is not committed.

## Remaining

`letterboxd/facts/links.json`, `facts/scans/watchlist.json` and `facts/films/*` in D1 and R2 `letterboxd/facts/films/*` stay for a later slice, under a separate GO.
