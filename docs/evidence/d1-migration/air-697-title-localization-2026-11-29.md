# AIR-697 title localization read fix and read-only production report (2026-11-29 UTC)

Documentation impact: docs/reference/api/catalog.md, this evidence and its index entry.

## Cause

`/api/watchlist` (L0 read, 2026-11-29) returned `Outbreak` for `21io`/`tmdb:6950` while `/api/catalog/film/6950` returned `Эпидемия`. The localization lives on `film:tmdb:6950`; the title read looked up only `film:<id>`, so a Letterboxd-keyed member found nothing. The Worker also passes the sealed placeholder (no typed `tmdbLink`) ahead of the composed member, so the typed proof was dropped when films were de-duplicated by id.

## Fix

`catalogTitlesFromD1` resolves a typed-link Letterboxd-keyed member only through `catalogFilmIdentityBridge` (same refusal semantics), requiring the bridge TMDB id to equal the typed link, no active retirement and no `canonical_identity` disagreement; the localization is read for that owner only. A direct `film:<id>` row never decides ownership and a refusal gives no title (no foreign fallback). The entry with a typed movie link wins on duplicate ids. Cost: about 13 extra statements per typed member (route bound in the test raised to 44). Regression in `tests/watchlist-routes.mjs` (case 1d: a competing direct row with its own localization and a different TMDB claim does not beat the owner; case 1f): both bundled routes, localized title, separate original, Letterboxd title kept as alias, no duplicate, zero writes, redirect, canonical-identity conflict and owner retirement lend nothing. Client regression in `tests/film-permalink.mjs`: both permalinks, localized card, search by Russian, original and Letterboxd names, one card.

## Production read-only report (no writes, no sync, no model)

| Film | Identity/metadata/credits | Availability | Prediction | Fingerprint |
|---|---|---|---|---|
| Outbreak `21io`/tmdb_6950 | correct on both routes | shows present | saved on `/api/catalog/film/6950` (4.5, high); `None` on `/api/watchlist` and `/api/enrichment/view` key `21io` | saved on catalog route; `None` on the `21io` keys |
| Hope `E3vU`/tmdb_1058424 | correct, localized `Надежда` on catalog route only | 1 show | none | none |
| Bad Day `WnpI`/tmdb_1515392 | correct, localized `День наперекосяк` on catalog route; 17 unnamed credits | honest `unavailable`, no shows | none | none |

Gap: the Outbreak saved prediction and fingerprint are bound to the canonical permalink only; the `21io` alias reads show none. Not changed here: that binding belongs to AIR-712/AIR-649 consumer work. Hope and Bad Day have no saved prediction or fingerprint; producing them needs the queue (AIR-712). Bad Day is a retrospective case, not fresh-new-film SLA proof. The UI and the second permalink were not opened. `/api/enrichment/history` answered 400 without parameters, so history was not read.

Bad Day localization source/status was not read from D1 (the HTTP route does not expose it); the Russian title is shown by the catalog route, the earlier Wikidata absence is therefore unexplained here. The 17 unnamed credits are the count of credits without a stored name. Receipt, second permalink and history evidence are outstanding.

## Local verification

`npm run test:all` passed (EXIT 0, core and non-functional) and `npm run build` succeeded on the final checkout after the review fixes.
