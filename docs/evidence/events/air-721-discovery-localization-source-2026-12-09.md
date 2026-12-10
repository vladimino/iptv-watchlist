# AIR-721 follow-up: Discovery Russian title reaches canonical localization (offline proof, 2026-12-09)

Scope: root cause of the failed production acceptance of AIR-721 (Wolf Man shown in Started/Watchlist events while `/film/tmdb_710295` shows «Вульфмен»). **Offline evidence only; no production write, repair, backfill, flag, Task or migration was performed.** Production state was read with SELECT-only statements.

## Root cause (proven by reads)

- `film:tmdb:710295` is the sole trusted owner of tmdb 710295 / letterboxd `qzSI`. Its `film_dimension` localization is `missing` (initial state), there is no `film_localization_source` row and no owner review; the only alias is «Wolf Man».
- The Discovery admission `tmdb_710295` (current) carries `title` «Вульфмен» and `original` «Wolf Man» but no language field. The Film page reads that admission first, so it shows «Вульфмен»; no writer ever promoted that title into `film_localization_source`, so canonical `displayTitles` (the Events source) had nothing and fell back to the stored text.
- Upper bound of the same condition: 9954 Films with a current Discovery admission have localization `missing`.

## Fix (revised after the independent review of head `c01171f`)

- `src/discovery.js` `movieTitleSource`: a Discovery record gets `titleSource {source:'tmdb', language:'ru', languageBasis:'explicit', languageValue, observedAt}` only when the TMDB `translations` of the detail response contain an explicit `iso_639_1 = 'ru'` entry whose title equals the stored title. Cyrillic text, the request locale, the source name or a difference from the original title prove nothing.
- `src/canonical-discovery-admission-producer.js`, localization unit (P1.1, P1.2): the unit is the **projection-aware** operation `film_localization_projection` (origin `discovery`, ADR 0218 decision 3, ADR 0243 decision 2): the `discovery` source row, the effective dimension projection and the owner-review token are one fenced batch; the retired source-only `localization_source` kind is not used for a new write. Its evidence is the **committed current `discovery_admission` row** (`generation`, `payload_json`), re-read at the write by `applyDiscoveryLocalization`; the in-memory entry of the call site is never evidence. The event identity is `discovery:localization:<generation>`; the digest binds the value, the source evidence and the resolver inputs (`readProjectionInputs`), so a moved input, a superseded admission or a changed holder is a stale replay and never remapped to another Film (`replan` returns the input only for the receipt's own target). A Film that is absent, a refused identity, an unavailable owner domain (no source-only fallback) and a held projection write nothing. The observation key of the admission is not invented: the generation is the committed observation identity.
- Original title (P1.4): with an explicit proof the `film_mutation` input title is the entry's own `original` (verified original evidence) or none; the localized title is never written as the original and a stored original is never replaced. Entries without a proof keep their historical digest and replay semantics.
- Recoverable obligation (P1.3): the obligation is derived from data, not stored: a current movie admission with an explicit proof whose Film (trusted tmdb id) holds no `discovery` source row of that value (`PENDING_LOCALIZATION_SQL`). Each Discovery call settles at most `LOCALIZATION_PER_CALL` of them after the film unit and the origin's own reconcile, within the same deadline and with no new scheduler. Historical admissions have no proof, so they never match (no census, no backfill); a settled obligation never matches again; an interrupted, deferred, refused or held unit stays selectable. The film unit is followed by localization only after a terminal film result; counters are terminal evidence (`localized` applied, `localizationSettled`, `localizationSuperseded`, `localizationPending` for everything else, `localizationSwept`). The predicate has no supporting index (the only index of `discovery_admission` is `(media_kind, tmdb_id)`), so each call reads the admission rows once; a numbered migration was not added (schema delivery gate).
- `build.mjs`: `CanonicalMetadataSync` is bundled before `CanonicalDiscoveryAdmission`, which imports `applyFilmLocalizationProjection`, `filmLocalizationProjectionOperation` and `readProjectionInputs`.

## Checks (finding to test)

| Finding | Test |
| --- | --- |
| P1.1 projection-aware write | `tests/discovery-title-source.mjs` section 3: source row, `provisional` dimension row, one `film_localization_projection` receipt, no `localization_source` receipt; section 4: owner table unavailable writes nothing; section 5: reviewed dimension kept |
| P1.2 committed evidence | section 4: a superseded row, a committed row without proof and a foreign holder write nothing although the call site hands a proven entry; section 3: re-admission of the same value writes nothing, a changed title replaces source and projection |
| P1.3 recoverable obligation | section 6 and the bounded-catch-up block: no new admission, deferred unit (limit 0) kept and later settled, settled never reselected, unproven historical admission never selected, limit respected |
| P1.4 original title | section 6: new Film keeps `Wolf Man` as original; without original evidence the original stays null while the source is recorded |
| P1.5 real Events path | `tests/discovery-title-source-events.mjs`: real producer, then the real `GET /api/events` route (Started, both id spellings, Watchlist), Verity unchanged, only the title differs, order and payload bytes unchanged, a read writes nothing; the bundled Worker carries the writer ahead of the producer |
| mutation | `tests/discovery-title-source-mutation.mjs`: 22 mutants killed; `canonical-discovery-admission-producer-mutation.mjs`: 37 killed |

Known limits: the replay of a receipt left pending by a lost reply is covered by the receipted-write contract tests of the reused writer, not re-driven here; the `observation_key` column is not populated by Discovery for this entry kind and is not used.

## Which Films this repairs

- Fixed by the ordinary writer or its catch-up: Films whose current Discovery admission carries an explicit `ru` proof (a Discovery entry read or refreshed after delivery whose TMDB detail has the `ru` translation equal to the title).
- Not fixed: historical admissions without `titleSource` (up to 9954). They are not selected; no language is inferred for them.
- Wolf Man (`film:tmdb:710295`) is **not** repaired by deploy alone: its current admission has no proof.

## Targeted repair envelope for Wolf Man (prepared, NOT executed; needs a separate owner GO)

- Target: exactly `film:tmdb:710295` (tmdb 710295, letterboxd `qzSI`), admission `tmdb_710295`, expected stored original `Wolf Man`, expected localization dimension `missing` with no `discovery` source row.
- Observation: ONE fresh TMDB movie detail read of id 710295 (`language=ru-RU&append_to_response=translations`), accepted only if `translations.translations` holds an `iso_639_1 = 'ru'` entry whose `data.title` equals the detail title and is Russian text (the `movieTitleSource` rule). Otherwise stop: nothing is written.
- Operation: the existing owning path only: the Discovery acquisition records `titleSource` on the admission payload (a normal Discovery re-read of this one id through the existing catalog-detail path), then `applyDiscoveryLocalization` writes the projection-aware `film_localization_projection` receipt (origin `discovery`, event `discovery:localization:<generation>`). No direct SQL, no other Film, no Event or R2 history write.
- Preconditions: route `open`, trusted non-conflicting identity for both claims, no owner or reviewed localization, owner domain readable.
- Idempotency: the digest binds value, source evidence and resolver inputs; a repeat is a no-op.
- Readback: `displayTitles` for `film:tmdb:710295` returns `Вульфмен` (tier automatic, source discovery); `catalogEventFilmTitles` for the tmdb and letterboxd spellings; one new `film_localization_projection` receipt; the film revision moved once; Event payload bytes unchanged.
- Failure handling: a missing proof, refusal or held projection writes nothing; accounting is one provider call and one receipt.
- Out of scope: mass census or backfill, flags, Tasks, migration, AIR-781 activation, Event history rewrite.

## Review 2 follow-up (2026-12-10): bounded catch-up, commit-time source fence, verified original

- **Catch-up work is bounded.** The unwindowed predicate (JSON filter + `IN`/`NOT IN` subqueries + `ORDER BY random()`) cost ~733 ms per call on a 12 000-admission scratch table. The catch-up now reads a window of at most 2000 admission rows after the isolate cursor in `discovery_admission_identity` order (`SEARCH ... USING INDEX discovery_admission_identity`), runs the `explicit`-proof filter first and tests settlement with `EXISTS(trusted tmdb claim AND NOT EXISTS settled source row)` (indexed through `film_external_id_one_trusted` and the `film_localization_source` primary key): ~0.1-0.2 ms per window of the measured table. The cursor wraps at the end, so every admission is visited eventually and a permanently unsettled one never starves the others. No schema change.
- **Settlement uses the source evidence**: a Film `discovery` source row settles an observation when it is a newer observation, or the same observation time with the same value and source version. An older or different row leaves the obligation open. Tests: newer observation settles, older row of another value stays open, window of one still reaches every obligation.
- **Commit-time source fence**: the projection batch carries a witness (`discovery_admission` row still current, same generation, same proven value and observation time, Film still holds the trusted non-conflicting tmdb claim); any drift refuses with the retryable `film_person_precondition` and the catch-up republishes the current observation. The witness is part of the receipt digest only when present.
- **Verified original title**: the proof carries `originalTitle` from the TMDB detail `original_title`; the admission never takes the original from the candidate/EPG title.
- Nothing was run against production; the Wolf Man repair envelope above remains prepared, not executed.
