# AIR-980: Person dictionary-era compatibility, inventory and retirement

21 Dec 2026, offline (local code and tests on `origin/main` `4febb5e`). No production call, no D1/R2/flag/Task/Access change, no migration. Owner intent of 21 Dec (no return to the dictionary) is an intent decision, not a production GO. R2 `people.json` is covered by [AIR-819](https://trello.com/c/yIs9S6AZ) readers, [AIR-820](https://trello.com/c/TYmbu7i0) writers and [AIR-821](https://trello.com/c/9dvgSlVo) per-object delete and is not touched here. Overlap with [AIR-964](https://trello.com/c/zELVaYmP): its retain disposition of the mirror writes ([evidence](air-964-opt1-person-writes-retain-2026-12-19.md)) stands; this card changes no writer.

## Inventory

| Path | Class | Evidence |
| --- | --- | --- |
| Lifecycle contract Person dictionary input: `personFacts` (`store.personOverrides` / `personNameIndex`), `personLocalization` dictionary branches, dictionary alias seeds in `personView`, `legacyPersonName` override lookup, `enrichmentStore` `personOverrides` | **Removed** | No production caller supplies it: `enrichmentStore` defaulted `personOverrides={}` and never `personNames`, `scripts/snapshot-store.mjs` passed `[]`/`{}`, admin `adminPersonRecord` passed `dictionary:null`, `data/person-names.json` and the build constant are gone (S9). Reads stay identical for every input production can produce. |
| `personOverridesFromSource` guard and its export | **Removed** | Always returned `{}`; `tests/person-dictionary-retirement.mjs` now forbids the sources instead. |
| `retireCompatibilityProjection` and `--retire-projection` | **Removed** | Only ever returned `projection_consumers_unreplaced`; wrote nothing. |
| Name policy historical bridge (`candidateOfFact`, rank 50, `sufficient=false`) | **Retain** | Stored `person_dimension` rows with `source`/`authority` `dictionary` (869 demoted by O5) remain the only display name for Persons with no external name. Removing it drops owner-visible names: needs an owner decision and an enrichment replacement. |
| Fences refusing dictionary as a writer (`reviewedWrite`, `replacesStored`, `dictionaryWrite` hold in `canonical-person-state.js`, `person-enrichment-writer.js` RESERVED, `film-person.js` untrusted authority) | **Retain** | They are what makes a return of the dictionary impossible; tested by `tests/person-dictionary-retirement.mjs`. |
| `src/person-dictionary-demotion.js` and its production operator | **Retain, owner to confirm** | Dormant, GO-gated. Card records `eligible=0`; the readback was not repeated here (no production call). Candidate for deletion after the owner confirms the readback. |
| `canonical-person-shadow.js` writes of `person`, `person_alias`, `film_person_credit`, `film_person_credit_record` | **Retain** | Live consumers: `person-enrichment-store.js` `PERSON_LIVE` and bootstrap, `person-enrichment-activation.js`, `catalog-enrichment-producer.js` (credits and Person existence), `prediction-model-input.js` credits, `canonical-person-owner-registration.js`, `catalog-d1.js`. The mirror is AIR-964's retain disposition. |
| Film-title dictionary (`data/film-titles.json`, `canonical-dictionary-producer.js`, `localization-*.js` titles) | **Out of scope** | Film titles keep their reviewed dictionary. |

## Verification

`tests/film-person*.mjs`, `tests/lifecycle-parity.mjs`, `tests/projector-view-parity.mjs`, `tests/person-dictionary-*.mjs` and `tests/canonical-person-*.mjs` pass locally. The natural Film+Person read, credits, merge/split, provenance and enrichment suites are unchanged and green (full `npm test` result in the PR).

## Forks left for the owner

1. Remove the stored historical bridge (changes owner-visible names of Persons with no external or owner name; needs an enrichment replacement first).
2. Replace the `person` / `film_person_credit` consumers and then drop the compatibility projection (a material architecture change with its own ADR, schema and operation gate).
3. Delete the dormant O5 operator after a fresh owner-approved read-only readback of `eligible=0`.
