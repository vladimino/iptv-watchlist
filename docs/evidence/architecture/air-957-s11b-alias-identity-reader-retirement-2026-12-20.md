# AIR-957 S11b: retirement of alias-only Letterboxd identity in readers

20 Dec 2026. Offline on the real migration chain. Owner GO to continue S11 after AIR-956 S11a Done and deployed (merge `b436b9fd`, descendant `488a6b76`). No production read or write, flag, Scheduled Task, Access change, forced Producer run, retry, reset or Watchlist edit.

Card: https://trello.com/c/XhkQf32V. Exit condition: ADR 0241 decision 10 — every verified admission writes the `letterboxd` claim and no reader needs `film_alias` kind `letterboxd_short_code` as identity proof. Related: [AIR-956 S11a](air-956-s11a-film-facts-writer-retirement-2026-12-20.md). AIR-958 (S11c Ratings-link) is a different card and is not this delivery.

## Code search (this delivery)

Identity readers (`src/canonical-catalog-reader.js`, `src/canonical-producer-workflow.js`, `src/personal-consumer-route.js`) do not `SELECT` from `film_alias`. Verified lid is the trusted, non-conflicting `film_external_id` scheme `letterboxd` row, with redirect and claim-contest fences.

| Path | Finding |
| --- | --- |
| `catalogFilmIdentityBridge` / `catalogStartedFilm` / `catalogMemberProjectionsFromD1` | Typed claim only. Alias-only lid is `absent`. Untrusted lid is `conflict`. Redirect source is `retired`. TMDB-only Film is `ok` with `lid: null`. |
| `catalogClaimSourceIds` | Lid join is now `trusted=1 AND conflicting=0`. Untrusted and alias-only lids are not source ids. Physical `tmdb_<n>` admission ids remain. |
| `catalogMetadataFromD1` | Claims and physical `film:<id>` rows only. Alias-only lid is omitted. The `film:<lid>` row is a physical Film, not a verified lid. |
| `catalogEventFilmTitles` / `catalogSurfaceTitles` | Letterboxd references go through `provenClaimFilms` (trusted claim + identity proof). Alias-only is unproven. |
| `resolveIdentity` | Trusted letterboxd claim, else existing `film:<lid>` entity key. Alias is not read. `via='own'` remains entity-key resolution, not alias-as-proof. |
| `resolveConsumerItems` | Trusted claims only. Alias-only lid stays `filmId: null`. |

## KEEP: alias is not destroyed

These modules still read or write `film_alias`. They are navigation, display, search, merge copy, compare-only shadow, admission writers, or historical leads. They are not identity proof.

| Path | Use |
| --- | --- |
| `src/film-search-index-writer.js`, `src/film-search-reader.js` | Search terms, including `letterboxd_short_code`. |
| `src/film-prediction-admission-provider.js` | Title text for prediction admission. |
| `src/watchlist-discovery-coverage.js` | Title coverage strings. |
| `src/canonical-read-model.js` | Display aliases on the Film view. |
| `src/film-admission-historical-reconcile.js` | Alias-as-lead classification. Not proof. |
| `src/canonical-mutations.js` | Merge copy of alias rows. |
| `src/canonical-producers.js` `shadowCompare` | Compare-only. |
| `src/film-admission.js`, `src/film-admission-unified.js` | Writers still store the short-code alias beside claims. Unified LID-first also writes the `letterboxd` claim. Remaining `admitRatedFilm` can still write TMDB plus alias without that claim; those Films stay absent on the lid bridge. Not S11c. |

No unprepared identity consumer of the alias was found. Personal/Search identity migration is out of this card; search KEEP is documented above.

## Real-schema regression

`tests/alias-identity-reader-retirement.mjs` on the sqlite3-CLI D1 stand-in (full numbered migration chain).

- Alias-only Film (`letterboxd_short_code`, trusted TMDB claim, no letterboxd claim): lid readers `absent` / unproven / unresolved; `catalogClaimSourceIds` omits the code; `readFilmNameInputs` still returns the alias; TMDB lookup is `ok` with `lid: null`.
- Trusted letterboxd claim: bridge `ok`, Started `found`, source ids include the lid, events title, consumer `filmId`, Producer `via='claim'`.
- Untrusted letterboxd claim: bridge/Started `conflict`; source ids omit the lid; Producer `producer_identity_ambiguous`.
- Redirect source: bridge/Started `retired`; proofs `redirected`.
- Contested lid (trusted on one Film, untrusted on another): `conflict` / `producer_identity_ambiguous`.
- Existing `film:<lid>` without a claim: Producer `via='own'` (entity key); bridge still `absent`.

## Out of this delivery

No Watchlist edit, flag, force, production write, merge, S11c, Personal/Search identity migration, or destruction of historical alias rows. Code revert restores the untrusted-lid source-id join; it does not roll back data.
