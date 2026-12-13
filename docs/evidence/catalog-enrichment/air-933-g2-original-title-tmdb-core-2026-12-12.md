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
| `src/canonical-film-writers.js` | Value-bound `titleSource` carrier: legacy `{source,at}` stays unproven; TMDB attestation requires `film.titleProof` with trusted tmdb anchor; non-TMDB ranked writes auto-bind field+value; same-rank same-value attests once; identical attestation idempotent; title change replaces the whole carrier; strong reviewed/owner identity refuses any automatic same-value adoption/attest (including when the carrier is absent or lower-ranked); same-value lower-rank refusals are named skips |
| `src/catalog-enrichment-producer.js` | On a verified TMDB original, receipted `writeFilmFacts` with `originalTitle` + `source=tmdb` + `titleProof`; opens the writer even when scalar `writeFields` is empty; durable G2 outcomes classified from a single revision-bound read of stored title/carrier/standing; the classified `{g2,facts}` pair is kept together for every later durable publish (never a stale outcome under a freshly re-read revision); every durable G2 coverage publish re-asserts that Film revision (moved witness → write nothing, part stays due); incomplete-core G2 published once on the repairable path (not a second unguarded due-row write); never uses `movie.title` / localization / EPG / LID; absent/unreadable clears nothing |
| `src/prediction-model-input.js` | Narrow P3 diagnostic: `proof` `attested` \| `unproven` \| `missing` \| `unknown`; material state stays `present` when the title is readable even if proof is unknown/mismatched; `film_dimension` is expected — schema-absent or other `TITLE_SOURCE_SQL` failure → diagnostic `unreadable` / proof `unknown` (not unproven), without aborting the material Film read; material basis and `modelMetadata.original` unchanged (`BASIS_VERSION` 1) |

Fences reused: lease, control generation, plan epoch, anchor set, provenance mode/revision, `requireExisting`, receipt unit, search-index unit inside `writeFilmFacts`. Owner / dictionary / reviewed protection and `TITLE_SOURCE_ORDER` unchanged.

## Offline fixtures

- `tests/catalog-enrichment-sources.mjs` — parse original_title; anchor mismatch; not in flat fields.
- `tests/catalog-enrichment-producer.mjs` — new Film fill with value-bound carrier; scalars already settled; same-value adoption from discovery; owner/dictionary protected (different and equal value → `owner_kept` / `dictionary_kept`, never false `attested_idempotent`); blank/unreadable/mismatch do not clear; lower-rank EPG corrected; durable G2 `missing` / `attested` / protected / idempotent on coverage note; incomplete six-field core retains G2 without inventing settlement; concurrent owner change between G2 classification and settlement (terminal + incomplete-core) does not publish attested coverage; incomplete-core regression: owner change after classification before repairable publish cannot pair a stale `attested` with a fresh revision; localization unchanged; no extra TMDB request.
- `tests/canonical-film-writers.mjs` — legacy tmdb rank-only; same-rank attestation once; idempotent replay; title change replaces proof; untrusted anchor stays legacy; no downgrade of attested carrier; equal-value owner/dictionary named skips; strong identity with absent or lower-ranked carrier refuses same-value TMDB attest.
- `tests/prediction-model-input.mjs` — legacy unproven vs attested; dictionary attested as dictionary; malformed / value mismatch / wrong anchor keep material present and `compareBasis=same`; injected `TITLE_SOURCE_SQL` failure and schema-absent (`no such table`) → diagnostic unknown (not unproven), material digest unchanged.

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

| Reason | Rule |
| --- | --- |
| `owner_kept` / `reviewed_kept` | Strong owner or reviewed identity (including equal-value title) |
| `higher_ranked_carrier` | Non-strong identity whose `titleSource` ranks above `tmdb` (owner/dictionary carrier without strong standing) — include clauses omit them; do not count as residual |
| `no_tmdb_anchor` | No holding TMDB anchor under `Plan.computeAnchors` (ambiguous/duplicate, retired, other-owner, missing) |
| `core_tmdb_inapplicable` | core/`tmdb` `not_applicable`, redirected Film, or still due/repairable (not a residual re-arm target) |
| `already_attested` | Value-bound attested TMDB proof matching stored title and trusted anchor |

### Re-arm execution shape (existing lifecycle only)

| Lever | Existing mechanism |
| --- | --- |
| Signal | `enrichment_signal` kind `source_changed`, `part='core'`, `source='tmdb'` (same consume path as Discovery / language-upgrade). `effectStatements` reopens matching part/source rows in `complete`/`complete_with_gaps`/`needs_attention`/`deferred_repair`/`identity_disagreement`/`due` whose applied `source_version` is not the signal digest **and** complete — a digest that never equals the applied version reopens every selected matching core/`tmdb` row (including already-due/deferred/attention) and clears `retry_at`; never touches credits/localization/`not_applicable` |
| Emission precondition | Only emit for Films that currently match the **include** predicate (terminal core/`tmdb`, applicable TMDB anchor, not strong, not higher-ranked carrier, not already attested). Selection is guarded at emit time; a Film that left the include set between census and emit is skipped |
| Stable dedupe | One signal key `(kind,subject,source,part)` with `cause_digest` bound to a stable residual digest (for example `air-933-g2-residual` + film id / include generation). Identical digest does not re-arm (`emitStatement` / ON CONFLICT); a new digest re-arms. Do not wipe `retry_at` of an unrelated in-flight transport/repair by re-emitting the same digest |
| Cooldown / moved row | A Film that is already `due`/`deferred_repair` with a future `retry_at` is reopened by `source_changed` (clears `retry_at`) — therefore residual emission must exclude rows that are already non-terminal, so an in-flight backoff is not bypassed. After a successful emit+consume, ordinary transport/repair backoff applies again |
| Natural cover | Verified TMDB source change already emits the same `source_changed` and reopens stale core/`tmdb` only |
| Selection bound | Keyset by `film_id` (same family as catch-up pages: 50 Films per guarded emission batch) over the include predicate; dedupe by film id; no cursor/parts reset |
| Work per Film (first attempt) | At most one ordinary core/`tmdb` refresh request and, when scalars are already filled, one receipted `writeFilmFacts` title attestation; existing lease, control generation, plan/refresh epoch, statement budget |
| Cost / coverage formula (offline until GO) | Let `selected = |include|` at emit time. **First-attempt:** `pages = ceil(selected / 50)`; `initial_fetches ≤ selected`; `initial_writer_opens ≤ selected`. **Retry-inclusive (existing limits, not a wall-work guarantee):** each Film may additionally fetch under ordinary transport/repair backoff (`REPAIR_WAKE_*`, statement budget per drain tick); total fetches can therefore exceed `selected`. Drain statement budget × selection pages bounds how many Films a drain tick can *start*, not the wall-clock work of retries. Protected/inapplicable/higher-ranked rows are typed exclusions, not failed attestation. Live counts (including legacy rank-only `titleSource=tmdb`) are measured under that GO |

No second producer, no bulk status wipe, no credits/localization sweep. Code delivery alone is not X2 PASS. This card does not authorize the GO.

## Documentation

`docs/reference/domain/catalog-enrichment.md`, `film-person.md`, `prediction-model-input.md`; this evidence entry.
