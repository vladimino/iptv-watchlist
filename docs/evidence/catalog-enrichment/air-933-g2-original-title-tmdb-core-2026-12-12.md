# AIR-933 G2: confirmed Film original title through TMDB core (offline)

Date: 12 Dec 2026 (Europe/Madrid). Scope: offline implementation evidence for [AIR-933](https://trello.com/c/15rFLLYX). No production read or write, no flag, Task, Access, migration, census or re-arm.

## Defect

`parseTmdb` identity-checked the TMDB detail (`json.id`) but dropped `json.original_title`. The Catalog Enrichment core path called `writeFilmFacts` with `film:{contractVersion}` only and could settle when every scalar field was already filled without opening a writer. Predictions X2 ([AIR-897](https://trello.com/c/vdnOqIlv)) recorded G2: no Enrichment attestation of TMDB `original_title`, and P3 did not bind `titleSource`.

## Fix (code)

| Surface | Change |
| --- | --- |
| `src/catalog-enrichment-plan.js` | `readOriginalTitle`: verified non-blank string / absent empty / unreadable missing-or-bad shape |
| `src/catalog-enrichment-sources.js` | `parseTmdb` exposes `observation.originalTitle` outside the six `CORE_FIELDS` flat map |
| `src/title-source-carrier.js` | Shared titleSource helpers (`TITLE_SOURCE_ORDER`, value-bound validation) for writers and P3 |
| `src/canonical-film-writers.js` | Value-bound `titleSource` carrier: legacy `{source,at}` stays unproven; TMDB attestation requires `film.titleProof` with trusted tmdb anchor; non-TMDB ranked writes auto-bind field+value; same-rank same-value attests once; identical attestation idempotent; title change replaces the whole carrier |
| `src/catalog-enrichment-producer.js` | On a verified TMDB original, receipted `writeFilmFacts` with `originalTitle` + `source=tmdb` + `titleProof`; opens the writer even when scalar `writeFields` is empty; durable G2 outcomes on core/tmdb coverage note; never uses `movie.title` / localization / EPG / LID; absent/unreadable clears nothing |
| `src/prediction-model-input.js` | Narrow P3 diagnostic: `proof` `attested` \| `unproven` \| `missing` \| `unknown`; material state stays `present` when the title is readable even if proof is unknown/mismatched; material basis and `modelMetadata.original` unchanged (`BASIS_VERSION` 1) |

Fences reused: lease, control generation, plan epoch, anchor set, provenance mode/revision, `requireExisting`, receipt unit, search-index unit inside `writeFilmFacts`. Owner / dictionary / reviewed protection and `TITLE_SOURCE_ORDER` unchanged.

## Offline fixtures

- `tests/catalog-enrichment-sources.mjs` — parse original_title; anchor mismatch; not in flat fields.
- `tests/catalog-enrichment-producer.mjs` — new Film fill with value-bound carrier; scalars already settled; same-value adoption from discovery; owner/dictionary protected; blank/unreadable/mismatch do not clear; lower-rank EPG corrected; durable G2 `missing` / `attested` on coverage note; localization unchanged; no extra TMDB request.
- `tests/canonical-film-writers.mjs` — legacy tmdb rank-only; same-rank attestation once; idempotent replay; title change replaces proof; untrusted anchor stays legacy; no downgrade of attested carrier.
- `tests/prediction-model-input.mjs` — legacy unproven vs attested; dictionary attested as dictionary; malformed / value mismatch / wrong anchor keep material present and `compareBasis=same`.

## Residual population (not closed by this card)

Exact bounded selection for a **later, separately authorized** core/tmdb re-arm (no production census or execution here):

**Include** a Film when all hold:

1. Trusted, non-conflicting TMDB claim present (Enrichment applicability / anchors).
2. `catalog_enrichment_state` core/`tmdb` is terminal (`complete` or `complete_with_gaps`), not `not_applicable`.
3. Identity row is not strong owner/reviewed (exclude with typed reason `owner_kept` / `dictionary_kept` / `reviewed_kept`).
4. At least one of:
   - `film.original_title` blank; or
   - identity `titleSource` missing / unranked / lower than `tmdb`; or
   - same-rank `titleSource.source='tmdb'` that is **not** value-bound (legacy `{source,at}` only, or field/value/anchor mismatch against the stored title and trusted claim) — the ambiguous cohort from P1.1.

**Exclude** with typed reasons: strong owner/reviewed identity; no trusted TMDB; core/tmdb inapplicable or still due; already value-bound attested TMDB proof matching stored title and trusted anchor.

**Re-arm shape** (existing lifecycle only): reopen core/`tmdb` for the selected Films (dedupe by film id), respect existing cooldowns/aggregates/limits, no cursor/parts reset, no credits/localization sweep, no second producer. Natural C1 reopen also covers Films that hit a verified source change. Cost/coverage counts (including how many are legacy `titleSource=tmdb` without binding) are measured under that GO; this card does not authorize it. Code delivery alone is not X2 PASS.

## Documentation

`docs/reference/domain/catalog-enrichment.md`, `film-person.md`, `prediction-model-input.md`; this evidence entry.
