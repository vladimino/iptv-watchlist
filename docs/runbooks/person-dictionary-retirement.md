# Person dictionary retirement (S9, AIR-980)

[AIR-766](https://trello.com/c/cocZEyqV) / [AIR-767](https://trello.com/c/Gd9DPm5m) / [ADR 0236](../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) §10 and §11.9. **Delivering this code deletes no data and authorizes nothing.** Deploying it writes no live D1 rows, does not drop the O3 compatibility projection, does not re-arm enrichment, and does not delete R2 `people.json`.

## What S9 already removed (code; this deploy)

- `data/person-names.json` is gone from the repository. `build.mjs` no longer embeds `PERSON_NAME_DICTIONARY`. Film titles keep `FILM_TITLE_DICTIONARY`.
- `src/sources.js` no longer builds a Person overlay map and no longer hardcodes `actor/chris-pratt`. Programme, watchlist and EPG Person names are owner overlay plus the provisional Wikidata/Letterboxd cache.
- Admin `personView` no longer elevates a dictionary or a `people.json` cache row to reviewed. `people.json` remains a frozen provisional cache.
- `withVerifiedNames` is removed from the production Canonical Person module.
- Person reviewed writes (`reviewedWrite`, localization upsert, HOLD) accept **owner** only. Incoming dictionary does not stamp a new reviewed `person_dimension` row.
- Offline snapshot load no longer reads the dictionary file or parses a Chris Pratt override.
- Tests use `tests/fixtures/person-names-sample.json`. A retirement test forbids reimport of the live file.

Former dictionary **names** were kept as a temporary historical display bridge until [AIR-980](https://trello.com/c/hWC41MdJ) retired it (below). Owner reviews, external provenance and identity are unchanged.

## What AIR-980 removed (code only, 21 Dec 2026)

Owner decisions of 21 Dec: no return to the dictionary is planned; the stored historical name bridge is removed in code; the dormant O5 demotion operator is deleted. Nothing here touches D1, R2, flags, Tasks or Access, and no production check was made or is required (the owner decided that none is needed; this page claims no fresh `eligible=0` readback).

- The static Person-name input channel of the lifecycle contract (`personNames`, `personNameIndex`, `personOverrides`, `facts.dictionary`, dictionary alias seeds, `personOverridesFromSource`) and the `--retire-projection` command.
- **The historical name bridge** (name policy rank 50, `sufficient=false`; `bridge` tier of `candidateOfFact`, read-model tier `historical_bridge`, status `historical`). A stored `person_dimension` row with `source`/`authority` `dictionary` (reviewed, or demoted: `provisional`, provenance `demotedFrom: dictionary`) now maps to **no candidate**: it is no display name, stays stored untouched as evidence and a searchable `unverified` alias, and a Person whose only name is such a row reads as `missing` (the pending-enrichment state, original name as identity evidence). After the bridge is gone, the Persons demoted by the earlier O5 operation show a name only from an owner, external (Wikidata/TMDB) or validated AI source; until one exists they read `missing`.
- **Enrichment eligibility does not depend on the bridge, but removal does not by itself start a new run.** Queue selection is by typed state (`person_enrichment_state`, cohort, lookups); the stored display only feeds `mayReplace` and `aiEligible`, and a dictionary-era row now maps to no stored display. A Person that never finished enrichment is picked up as before. A Person that already finished (external lookups `complete`/`complete_with_gaps`, AI row answered, `answeredDigest` equal to `inputDigest`, which is what a Person re-armed by the earlier O5 operation and then processed looks like) stays as it is: no lookup repeats before its `recheck_at` (7 days with gaps, 30 days complete, 90 days absent), the answered AI row is not selected and is never reopened by a recheck, so the AI fallback does not run again. Only the external recheck can write a name for such a Person, and only if an external source then has one. A Person whose AI answer had produced a name already displayed that name (AI outranks the removed bridge). Which production Persons are in which state was not read (no production access); a re-arm (`person_changed`) is a separate owner operation and is not part of this change. Proven in `tests/person-enrichment-lane.mjs` (both a never-processed and an already-finished demoted-only Person) and `tests/person-enrichment-plan.mjs`.
- **The O5 demotion operator** (`src/person-dictionary-demotion.js`, `scripts/person-dictionary-demotion-production.mjs` and their tests) is deleted. Per the card the O5 demotion was executed (869 rows demoted); this page records no new readback. Nothing live imported it; `tests/person-dictionary-retirement.mjs` forbids a reimport. The `dictionary_demotion` signals it stored stay: the drain still reads them to serve those Persons first ([AIR-1003](https://trello.com/c/zkrH4LTm), [contract](../reference/domain/catalog-enrichment.md)), and nothing emits that cause any more, so the set is closed. Removing that priority is separate work ([producer runbook](catalog-enrichment-producer.md)). Restoring names would need a forward correction, not a rollback.
- **The open Person search index** ([AIR-982](https://trello.com/c/vgbkePXK)) holds units computed with the bridge. This change raises `PERSON_SEARCH_BUILDER_VERSION` to 2: a deploy rewrites no unit, so after it a parity pass, and a repair for the stale units, are due under their own owner GO ([runbook](person-search-index-backfill.md#after-a-change-of-the-unit-rules)). Until then a Person whose only name was a dictionary-era row can still sort by it.

The O3 compatibility projection (`person`, `person_alias`, `film_person_credit`, `film_person_credit_record`, written by `src/canonical-person-shadow.js`) is **kept**: `person` is the identity row for enrichment bootstrap and `PERSON_LIVE`, and credits are read by the producer, prediction input and catalog reads (see the [AIR-980 evidence](../evidence/film-person/air-980-person-dictionary-retirement-inventory-2026-12-21.md)). Replacing those consumers is [AIR-964](https://trello.com/c/zELVaYmP) territory and needs its own ADR, schema gate and owner GO.

## What must not happen

- Mass UPDATE or DELETE of `person_dimension` (or aliases/conflicts) on deploy.
- Bulk `person_changed` / enrichment re-arm.
- Dropping `src/canonical-person-shadow.js` dual-write of the legacy `person` compatibility projection.
- Deleting live R2 `people.json` contents.
- Touching the Film-title dictionary (`data/film-titles.json`, `canonical-dictionary-producer.js`).

## people.json and mirror inventory

| Path | Role now |
| --- | --- |
| R2 `people.json` | Frozen provisional Wikidata/Letterboxd name cache. Not a Person authority. Not deleted here ([AIR-819](https://trello.com/c/yIs9S6AZ)/[AIR-820](https://trello.com/c/TYmbu7i0)/[AIR-821](https://trello.com/c/9dvgSlVo)). |
| Owner-review overlay (`admin/owner-reviews.json` / D1 owner-review rows) | Owner decisions. Unchanged. |
| `person_dimension` rows with `authority`/`source` `dictionary` | Kept as stored evidence; no name authority. |
| O3 compatibility projection | Kept, see above. |

A code revert does not restore `data/person-names.json` as a live authority and does not undo the earlier O5 write.
