# AIR-721 follow-up: Discovery Russian title reaches canonical localization (offline proof, 2026-12-09)

Scope: root cause of the failed production acceptance of AIR-721 (Wolf Man shown in Started/Watchlist events while `/film/tmdb_710295` shows «Вульфмен»). **Offline evidence only; no production write, repair, backfill, flag, Task or migration was performed.** Production state was read with SELECT-only statements.

## Root cause (proven by reads)

- `film:tmdb:710295` is the sole trusted owner of tmdb 710295 / letterboxd `qzSI`. Its `film_dimension` localization is `missing` (initial state), there is no `film_localization_source` row and no owner review; the only alias is «Wolf Man».
- The Discovery admission `tmdb_710295` (current) carries `title` «Вульфмен» and `original` «Wolf Man» but no language field. The Film page reads that admission first, so it shows «Вульфмен»; no writer ever promoted that title into `film_localization_source`, so canonical `displayTitles` (the Events source) had nothing and fell back to the stored text.
- Upper bound of the same condition: 9954 Films with a current Discovery admission have localization `missing`.

## Fix

- `src/discovery.js` `movieTitleSource`: a Discovery record gets `titleSource {source:'tmdb', language:'ru', languageBasis:'explicit', languageValue, observedAt}` only when the TMDB `translations` of the detail response contain an explicit `iso_639_1 = 'ru'` entry whose title equals the stored title. Cyrillic text, the request locale, the source name or a difference from the original title prove nothing.
- `src/canonical-discovery-admission-producer.js`: `titleSourceOf` re-validates the proof on the committed entry; `admitDiscoveryFilms` then writes one `discovery` source row through the existing fenced, receipted `applyLocalizationSource` (operation `localization_source`, origin `discovery`), after the film unit and also for an existing Film with a filled `original_title`. The original title and the source candidate stay separate. The film mutation digest is unchanged. No canonical table is written directly. Failures are counted as refused/failed, never acknowledged before the durable write.
- `build.mjs`: `CanonicalMetadataSync` is bundled before `CanonicalDiscoveryAdmission`, which now imports its localization writer.

## Checks

`tests/discovery-title-source.mjs` (core) and `tests/discovery-title-source-mutation.mjs` (non-functional, 16 mutants killed) drive the actual acquisition function and the actual admission writer: Wolf Man/Вульфмен for the tmdb and Letterboxd forms through `catalogEventFilmTitles` and `displayTitles` (tier automatic, source discovery); repeat of one observation is a no-op (no receipt, no revision); a changed verified title replaces the row; no proof, another language, conflicting identity: no write and the fallback stays; a reviewed dimension keeps precedence; another Film is untouched.

## Which Films this repairs

- Fixed by the ordinary writer: Films whose Discovery entry is read or refreshed again after delivery and whose TMDB detail carries the explicit `ru` translation equal to the title.
- Not fixed: historical admissions without `titleSource` (up to 9954). They are not touched by a sweep; no language is inferred for them.
- Wolf Man needs a separate targeted repair envelope under an owner GO (exact identity `film:tmdb:710295`, source TMDB `translations`, readback through `displayTitles`, no Event history write). It is prepared, not executed.
