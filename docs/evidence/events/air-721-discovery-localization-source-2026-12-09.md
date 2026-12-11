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
- Recoverable obligation (P1.3): derived from data, not stored; the current definition (windowed, random start, writer-rule settlement, reserve and counters) is in the section "Review 3 status" below, which supersedes any earlier wording here.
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

## Review 3 status (2026-12-11): what is delivered and what is not

Delivered and tested (all offline, no production read or write):

- **Bounded catch-up work.** Each call reads a window of at most 2000 `discovery_admission` rows (`SEARCH ... USING INDEX discovery_admission_identity (media_kind=? AND tmdb_id>? AND tmdb_id<?)`) starting at a RANDOM point of the identity range (one wrap to the start when nothing is found), then tests only that range. There is no isolate-local cursor and no stored position, so fresh Workers, interrupted calls and held or refused prefixes cannot pin the catch-up to the same rows. Progress is eventual in probability (every unsettled obligation lies in the window of some start with positive probability); it is not a deterministic guarantee, and a deterministic one would need a stored obligation (schema), which is not added here.
- **Measured** on a 12 000-admission scratch table with a trusted tmdb claim per Film: the former unwindowed predicate 733 ms per call. Current query: dense proven cohort (every admission carries a valid proof, none settled, 5 rows found early) avg 0.72 ms (max 4.1 ms); dense cohort with every observation settled (full 2000-row window scan, empty result, the repeated-empty case) avg 6.8 ms (max 8.9 ms). Plan: index search on the admission identity, `EXISTS` through `film_external_id_one_trusted`, source row through the `film_localization_source` primary key. These are SQLite-CLI wall times on a scratch file, not D1 billed rows; a D1 reads-per-call figure was not measured.
- **Candidates and settlement follow the projection writer.** A candidate is what the unit would accept: current admission, explicit tmdb `ru` proof, Cyrillic text, ISO observation time (24 characters), trusted tmdb claim. The writer replaces a stored `discovery` source only with a strictly newer observation, so a stored row whose `observed_at` is not older than the observation is settled for good (whatever its value or version); an older or absent row is an open obligation. Tests: newer, equal and older observation, Latin text, another source, another language, assumed basis and non-ISO time never select, and a selected obligation is written by the unit.
- **Counters and deadline.** `applied` counts only the terminal `applied` film outcome; any other non-noop film outcome is `unsettled`. The localization unit starts only with `LOCALIZATION_RESERVE_MS` (1000 ms) left; otherwise it is counted in `localizationDeferred` and stays derivable. A test shows the film unit finishing and the localization being deferred, then settled by a later call. The `unsettled` branch has no test (no fixture reaches a non-applied non-noop film outcome); it is a counter only and changes no behaviour.
- **Commit-time source fence** binds the whole proof identity: tmdb id, generation, canonical identity, observation key (`IS`), stored title, source, language, explicit basis, value and observation time, plus the trusted non-conflicting tmdb claim. Every writer that changes the proof writes a new generation (`upsertAdmissions`, `replaceCatalog`) or leaves `current` (`supersedeAdmissions`, owner exclusion); the poster update keeps the generation and rewrites only `$.poster`. Tests: interleavings of each bound part under one generation, the real `upsertAdmissions` path to the canonical source and `displayTitles`, a repeat of the same content in a later generation (no second publication), and the own-origin reconcile replay.
- **Verified original title** from the proof (`originalTitle`), never the EPG candidate title.

Not delivered yet: the UI fixtures tied to the actual route response and the executable single-target Wolf Man repair operation (P1.5a); both are open and nothing here is a production claim. The Wolf Man envelope above remains prepared, not executed.
