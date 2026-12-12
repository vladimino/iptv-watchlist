# AIR-933 G2: confirmed Film original title through TMDB core (offline)

Date: 12 Dec 2026 (Europe/Madrid). Scope: offline implementation evidence for [AIR-933](https://trello.com/c/15rFLLYX). No production read or write, no flag, Task, Access, migration, census or re-arm.

## Defect

`parseTmdb` identity-checked the TMDB detail (`json.id`) but dropped `json.original_title`. The Catalog Enrichment core path called `writeFilmFacts` with `film:{contractVersion}` only and could settle when every scalar field was already filled without opening a writer. Predictions X2 ([AIR-897](https://trello.com/c/vdnOqIlv)) recorded G2: no Enrichment attestation of TMDB `original_title`, and P3 did not bind `titleSource`.

## Fix (code)

| Surface | Change |
| --- | --- |
| `src/catalog-enrichment-plan.js` | `readOriginalTitle`: verified non-blank string / absent empty / unreadable missing-or-bad shape |
| `src/catalog-enrichment-sources.js` | `parseTmdb` exposes `observation.originalTitle` outside the six `CORE_FIELDS` flat map |
| `src/title-source-carrier.js` | Shared titleSource helpers (`TITLE_SOURCE_ORDER`, value-bound validation, `classifyStoredOriginalTitleG2`) for writers, producer G2 and P3 |
| `src/canonical-film-writers.js` | Value-bound `titleSource` carrier: legacy `{source,at}` stays unproven; TMDB attestation requires `film.titleProof` with trusted tmdb anchor; non-TMDB ranked writes auto-bind field+value; same-rank same-value attests once; identical attestation idempotent; title change replaces the whole carrier; same-value owner/dictionary/lower-rank refusals are named skips |
| `src/catalog-enrichment-producer.js` | On a verified TMDB original, receipted `writeFilmFacts` with `originalTitle` + `source=tmdb` + `titleProof`; opens the writer even when scalar `writeFields` is empty; durable G2 outcomes classified from a revision-consistent stored title/carrier/protected standing (never from unit state or offer alone); G2 retained on core/tmdb coverage when six-field core is incomplete; never uses `movie.title` / localization / EPG / LID; absent/unreadable clears nothing |
| `src/prediction-model-input.js` | Narrow P3 diagnostic: `proof` `attested` \| `unproven` \| `missing` \| `unknown`; material state stays `present` when the title is readable even if proof is unknown/mismatched; `TITLE_SOURCE_SQL` failures isolate to diagnostic `unreadable` without aborting the material Film read; material basis and `modelMetadata.original` unchanged (`BASIS_VERSION` 1) |

Fences reused: lease, control generation, plan epoch, anchor set, provenance mode/revision, `requireExisting`, receipt unit, search-index unit inside `writeFilmFacts`. Owner / dictionary / reviewed protection and `TITLE_SOURCE_ORDER` unchanged.

## Offline fixtures

- `tests/catalog-enrichment-sources.mjs` — parse original_title; anchor mismatch; not in flat fields.
- `tests/catalog-enrichment-producer.mjs` — new Film fill with value-bound carrier; scalars already settled; same-value adoption from discovery; owner/dictionary protected (different and equal value → `owner_kept` / `dictionary_kept`, never false `attested_idempotent`); blank/unreadable/mismatch do not clear; lower-rank EPG corrected; durable G2 `missing` / `attested` / protected / idempotent on coverage note; incomplete six-field core retains G2 without inventing settlement; localization unchanged; no extra TMDB request.
- `tests/canonical-film-writers.mjs` — legacy tmdb rank-only; same-rank attestation once; idempotent replay; title change replaces proof; untrusted anchor stays legacy; no downgrade of attested carrier; equal-value owner/dictionary named skips.
- `tests/prediction-model-input.mjs` — legacy unproven vs attested; dictionary attested as dictionary; malformed / value mismatch / wrong anchor keep material present and `compareBasis=same`; injected `TITLE_SOURCE_SQL` failure → diagnostic unknown, material digest unchanged.

## Residual population (not closed by this card)

Exact bounded selection for a **later, separately authorized** core/tmdb re-arm (no production census or execution here). Settlement of six-field core is **not** proof of G2 attestation.

### Applicability (exact Enrichment rule)

Reuse `Plan.computeAnchors` / `Plan.applicableSources` (not merely “a trusted claim exists”):

1. Exactly one trusted, non-conflicting `tmdb` row for the Film; it holds (`conflicting=0`, no `otherOwner`, no active `tmdb_retirement_decision` retire) — then `anchors.tmdb` is set and `applicableSources` includes `tmdb`.
2. Typed exclusions: ambiguous/duplicate scheme candidates, retired TMDB movie, other-owner claim, `not_applicable` core/tmdb, redirected Film, strong owner/reviewed identity (`owner_kept` / `dictionary_kept` / `reviewed_kept`).

### Include when applicable and all of the following hold

1. `catalog_enrichment_state` core/`tmdb` is terminal (`complete` or `complete_with_gaps`).
2. Identity is not strong owner/reviewed.
3. At least one of:
   - `film.original_title` blank; or
   - identity `titleSource` missing / unranked / lower than `tmdb`; or
   - same-rank `titleSource.source='tmdb'` that is **not** value-bound (legacy `{source,at}` only, or field/value/anchor mismatch against the stored title and trusted claim) — the ambiguous cohort from P1.1.

### Exclude with typed reasons

Strong owner/reviewed identity; no holding TMDB anchor under `computeAnchors`; core/tmdb inapplicable or still due/repairable; already value-bound attested TMDB proof matching stored title and trusted anchor.

### Re-arm execution shape (existing lifecycle only)

| Lever | Existing mechanism |
| --- | --- |
| Signal | `enrichment_signal` kind `source_changed`, `part='core'`, `source='tmdb'` (same consume path as Discovery / language-upgrade; `effectStatements` reopens only matching part/source rows whose applied `source_version` is not the signal digest and complete — a digest that never equals the applied version reopens every selected terminal core/`tmdb` row; never touches credits/localization/`not_applicable`) |
| Natural cover | Verified TMDB source change already emits the same `source_changed` and reopens stale core/`tmdb` only |
| Selection bound | Keyset by `film_id` (same family as catch-up pages: 50 Films per guarded batch) over the include predicate; dedupe by film id; no cursor/parts reset |
| Work per Film | At most one ordinary core/`tmdb` refresh (one detail fetch, one receipted `writeFilmFacts` title attestation when scalars already filled); existing lease, control generation, plan/refresh epoch, statement budget and transport/repair backoff |
| Cost / coverage formula (offline until GO) | `selected = |include|`; `pages = ceil(selected / 50)`; `fetches ≤ selected` (one TMDB detail each); `writer_opens ≤ selected`; wall work ≤ drain statement budget × pages; protected/inapplicable rows counted as typed exclusions, not as failed attestation. Live counts (including how many are legacy rank-only `titleSource=tmdb`) are measured under that GO |

No second producer, no bulk status wipe, no credits/localization sweep. Code delivery alone is not X2 PASS. This card does not authorize the GO.

## Documentation

`docs/reference/domain/catalog-enrichment.md`, `film-person.md`, `prediction-model-input.md`; this evidence entry.
