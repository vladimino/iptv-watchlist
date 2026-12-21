# AIR-980: Person dictionary-era compatibility, inventory and retirement

21 Dec 2026, offline (local code and tests on `origin/main` `4febb5e`). No production call, no D1/R2/flag/Task/Access change, no migration. Owner intent of 21 Dec (no return to the dictionary) is an intent decision, not a production GO. R2 `people.json` is covered by [AIR-819](https://trello.com/c/yIs9S6AZ) readers, [AIR-820](https://trello.com/c/TYmbu7i0) writers and [AIR-821](https://trello.com/c/9dvgSlVo) per-object delete and is not touched here. Overlap with [AIR-964](https://trello.com/c/zELVaYmP): its retain disposition of the mirror writes ([evidence](air-964-opt1-person-writes-retain-2026-12-19.md)) stands; this card changes no writer.

## Inventory

| Path | Class | Evidence |
| --- | --- | --- |
| Lifecycle contract Person dictionary input: `personFacts` (`store.personOverrides` / `personNameIndex`), `personLocalization` dictionary branches, dictionary alias seeds in `personView`, `legacyPersonName` override lookup, `enrichmentStore` `personOverrides` | **Removed** | No production caller supplies it: `enrichmentStore` defaulted `personOverrides={}` and never `personNames`, `scripts/snapshot-store.mjs` passed `[]`/`{}`, admin `adminPersonRecord` passed `dictionary:null`, `data/person-names.json` and the build constant are gone (S9). Reads stay identical for every input production can produce. |
| `personOverridesFromSource` guard and its export | **Removed** | Always returned `{}`; `tests/person-dictionary-retirement.mjs` now forbids the sources instead. |
| `retireCompatibilityProjection` and `--retire-projection` | **Removed** | Only ever returned `projection_consumers_unreplaced`; wrote nothing. |
| Name policy historical bridge (`candidateOfFact`, rank 50, `sufficient=false`) | **Removed (slice 2, owner decision 21 Dec)** | Stored `person_dimension` rows with `source`/`authority` `dictionary` (869 demoted by O5) now map to no candidate: no display name, kept as evidence and `unverified` aliases; the Person reads `missing` until owner/external/AI names exist. Enrichment selection and AI eligibility do not depend on the bridge, but removal starts no new run: an already-finished Person (terminal external lookups, answered AI row) stays unnamed until its external recheck (7/30/90 days); the answered AI row is never reopened by a recheck, so only a separate owner re-arm would re-ask the model. Proof: real-schema tests in `tests/person-enrichment-lane.mjs`, plus `tests/person-enrichment-plan.mjs`, `tests/canonical-person-reader.mjs`. Data rows are not touched. |
| Fences refusing dictionary as a writer (`reviewedWrite`, `replacesStored`, `dictionaryWrite` hold in `canonical-person-state.js`, `person-enrichment-writer.js` RESERVED, `film-person.js` untrusted authority) | **Retain** | They are what makes a return of the dictionary impossible; tested by `tests/person-dictionary-retirement.mjs`. |
| `src/person-dictionary-demotion.js` and its production operator | **Removed (slice 2, owner decision 21 Dec)** | Dormant and unreferenced by live code. Deleted with its tests, classification, writer-inventory and docs entries. The owner decided that no production readback is needed; no fresh `eligible=0` is claimed. `tests/person-dictionary-retirement.mjs` forbids reimport. |
| `canonical-person-shadow.js` writes of `person`, `person_alias`, `film_person_credit`, `film_person_credit_record` | **Retain** | Live consumers: `person-enrichment-store.js` `PERSON_LIVE` and bootstrap, `person-enrichment-activation.js`, `catalog-enrichment-producer.js` (credits and Person existence), `prediction-model-input.js` credits, `canonical-person-owner-registration.js`, `catalog-d1.js`. The mirror is AIR-964's retain disposition. |
| Film-title dictionary (`data/film-titles.json`, `canonical-dictionary-producer.js`, `localization-*.js` titles) | **Out of scope** | Film titles keep their reviewed dictionary. |

## Verification

`tests/film-person*.mjs`, `tests/lifecycle-parity.mjs`, `tests/projector-view-parity.mjs`, `tests/person-dictionary-*.mjs` and `tests/canonical-person-*.mjs` pass locally. The natural Film+Person read, credits, merge/split, provenance and enrichment suites are unchanged and green (full `npm test` result in the PR).

## Slice 2 (bridge and O5 operator retired)

Review nits of #1849 fixed in the same change: `legacyPersonName`/`legacyReviewed` wrappers inlined in `film-person-backfill.js` (the parity check still compares the same name and reviewed values), the unconsumed `facts.compatibilityProjection`/`facts.peopleJson` preflight fields disappeared with the operator, and a stray blank line in `scripts/lifecycle-parity.mjs`.

## Admin snapshot names (legacy mode)

`PEOPLE_SQL` in `src/canonical-catalog-reader.js` (admin snapshot Person names, `LIMIT 0` once `canonical_person_authority.mode='canonical'`) read `person_dimension` provisional/reviewed rows, so in legacy mode a dictionary-era value could still surface as a name. It now excludes rows whose `source` or `authority` is `dictionary` (`tests/canonical-admin-dictionaries.mjs`); owner and automatic names are unchanged. In canonical mode that query is inert and names come from the name-policy facts.

## Fork left for the owner

Replace the `person` / `film_person_credit` consumers and then drop the compatibility projection (a material architecture change with its own ADR, schema and operation gate; the owner routed it to [AIR-964](https://trello.com/c/zELVaYmP)).
