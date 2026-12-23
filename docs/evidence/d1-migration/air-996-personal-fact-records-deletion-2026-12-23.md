# AIR-996: slice 2 deletion of the fact records and frozen documents, 23 Dec 2026

**Verdict:** executed and read back. Slice 2 of the [deletion plan](../../runbooks/personal-frozen-rows-deletion.md) is gone from production.

**Used by:** [AIR-996](https://trello.com/c/gGJNCd75). Follows the [pins and coverage check](air-996-personal-fact-records-preflight-2026-12-23.md) and [slice 1](air-996-personal-frozen-rows-deletion-2026-12-23.md).

## Authorization

The Product Owner answered `GO` in the working chat on 23 December 2026 to the explicit slice 2 question: delete the 2287 `ratings_document` rows (digest `70a6cabd…`) and the 467 R2 objects under `letterboxd/facts/films/` (digest `d2d93756…`), accepting the losses named in the plan.

## Execution

- Preflight (read only): both digests equal the pins; stages `open` at generation = flip; Ratings `d1`/`open`; no trigger on `ratings_document`; database name and UUID checked; the last completed `main` deploy seen was `fa3fbf7e`, successful.
- Before-image: the archive named in the pins page, delivered to the owner in chat.
- D1: the three statements of the slice 2 block, one `executeRendered` batch, succeeded at 13:25:48 UTC.
- R2: 467 listed keys deleted one by one, each after an ETag check, 13:25:57 to 13:29:30 UTC.

## Readback

- Executing session: no target row or object; `personal_fact` 3968, `personal_rating_history` 1864 and the stage and Ratings markers unchanged.
- A separate agent with its own script (`SELECT`, R2 list and head only): `ratings_view` and `ratings_document` hold 0 rows; the six slice 1 keys and the `facts/films/` prefix are absent; the same counts and markers. Four objects remain under R2 `letterboxd/`: `admissions/verified-films.json` and `display-exclusion.json` (never in scope), and `ratings/migration.json` and `ratings/run.json` (copies of Stage C keys, outside both slices).
- Worker logs from 13:25 to 13:30 UTC: three `503` responses on `/api/catalog/available`. The same route, `/api/events` and `/api/started` also answered `503` several times in the six hours before the deletion, and all answered `200` afterwards. Their cause was not investigated.

## Limits

No before and after HTTP sample of pages was taken. The log window is about five minutes. The deployed Worker version was not read through the deployments API. The deletion script was a throwaway and is not committed.
