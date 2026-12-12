# AIR-933 G2: confirmed Film original title through TMDB core (offline)

Date: 12 Dec 2026 (Europe/Madrid). Scope: offline implementation evidence for [AIR-933](https://trello.com/c/15rFLLYX). No production read or write, no flag, Task, Access, migration, census or re-arm.

## Defect

`parseTmdb` identity-checked the TMDB detail (`json.id`) but dropped `json.original_title`. The Catalog Enrichment core path called `writeFilmFacts` with `film:{contractVersion}` only and could settle when every scalar field was already filled without opening a writer. Predictions X2 ([AIR-897](https://trello.com/c/vdnOqIlv)) recorded G2: no Enrichment attestation of TMDB `original_title`, and P3 did not bind `titleSource`.

## Fix (code)

| Surface | Change |
| --- | --- |
| `src/catalog-enrichment-plan.js` | `readOriginalTitle`: verified non-blank string / absent empty / unreadable missing-or-bad shape |
| `src/catalog-enrichment-sources.js` | `parseTmdb` exposes `observation.originalTitle` outside the six `CORE_FIELDS` flat map |
| `src/catalog-enrichment-producer.js` | On a verified TMDB original, receipted `writeFilmFacts` with `film.originalTitle` + `source=tmdb`; opens the writer even when scalar `writeFields` is empty; never uses `movie.title` / localization / EPG / LID; absent/unreadable clears nothing |
| `src/prediction-model-input.js` | Narrow P3 diagnostic: read identity `titleSource`; `proof` `ranked` \| `unproven` \| `missing` \| `unknown`; material basis and `modelMetadata.original` unchanged (`BASIS_VERSION` 1) |

Fences reused: lease, control generation, plan epoch, anchor set, provenance mode/revision, `requireExisting`, receipt unit, search-index unit inside `writeFilmFacts`. Owner / dictionary / reviewed protection and `TITLE_SOURCE_ORDER` unchanged.

## Offline fixtures

- `tests/catalog-enrichment-sources.mjs` — parse original_title; anchor mismatch; not in flat fields.
- `tests/catalog-enrichment-producer.mjs` — new Film fill; scalars already settled; same-value adoption from discovery; owner/dictionary protected; blank/unreadable/mismatch do not clear; lower-rank EPG corrected; localization unchanged; no extra TMDB request.
- `tests/prediction-model-input.mjs` — unproven vs ranked; same-value attestation keeps `compareBasis`/`modelInputDigest`; dictionary ranked as dictionary; unreadable provenance is unknown without erasing the value.

## Residual population (not closed by this card)

Films whose core already completed before this path existed stay idle until a natural C1 reopen or a **separately agreed** bounded core/tmdb re-arm (deduped, cooldown, no cursor/parts reset, no credits/localization sweep, no second producer). Predicate sketch for a later GO: trusted TMDB claim; core/tmdb terminal; stored `original_title` blank **or** identity `titleSource` missing/unranked/lower than `tmdb` **or** equal title with non-tmdb carrier; exclude strong owner/reviewed identity rows. Cost/coverage to be measured under that GO; this card does not authorize it. Code delivery alone is not X2 PASS.

## Documentation

`docs/reference/domain/catalog-enrichment.md`, `film-person.md`, `prediction-model-input.md`; this evidence entry.
