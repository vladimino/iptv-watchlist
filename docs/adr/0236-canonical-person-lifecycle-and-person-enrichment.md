# ADR 0236: One permanent Canonical Person with normalized credits, and automatic Russian-first Person enrichment

**Status:** Proposed
**Date:** 2026-12-01
**Decision date:** not decided. Direction approved by the Product Owner on the card (see [Owner direction](#owner-direction-on-the-card)); final ADR disposition pending
**Approval source:** not documented (Proposed)
**Related work:** [AIR-747](https://trello.com/c/KJoj97xA)
**Supersedes:** None. Revises the derived-only Person contract of ADR 0058, 0059, 0062 and 0065, and the affected parts of ADR 0009, 0037, 0072, 0099, 0126, 0130, 0211 and 0224 (see [Affected records](#affected-records)). Those records stay as history; their `Amended by` lines are added on Acceptance
**Superseded by:** None

## Context

Confirmed from the source and the contracts on 2026-12-01:

- **One human is several rows.** A Person row is role- and source-specific: `person:actor/<slug>`, `person:director/<slug>`, `person:tmdb_actor/<id>`, `person:tmdb_director/<id>`, `person:role/<text>` ([Film/Person contract](../reference/domain/film-person.md)). `person.role_id` is `UNIQUE`; `film_person_credit` is keyed `(film_id, person_id, role)`. One director-actor can be four rows.
- **The human is only derived.** `canonicalPersons()` groups those rows at read time (`same_key`, `owner`, `co_credit`) and stores nothing ([ADR 0058](0058-canonical-person-grouping.md), [reference](../reference/domain/canonical-person.md)). No stored human id, no redirect, no per-human state. `person_external_id` has no unique index on trusted ids, unlike `film_external_id`.
- **Enrichment is per record.** Localization is a `person_dimension` row per role record, so one human is enriched and corrected up to four times. [ADR 0211](0211-catalog-enrichment-producer.md) says "Person-name localization is not part of this record"; [ADR 0224](0224-russian-first-catalog-metadata.md) covers Film metadata only.
- **Russian names come from a static dictionary.** `data/person-names.json` (868 entries) is bundled by `build.mjs` as `PERSON_NAME_DICTIONARY`, read by `src/sources.js` (`REVIEWED_PEOPLE`, plus a hardcoded `actor/chris-pratt`), by `src/admin/read.js`, by `withVerifiedNames` in `src/domain/canonical-person.js` and by `scripts/snapshot-store.mjs`. The dictionary writer (`canonical-dictionary-producer.js`, `canonical-person-state.js`) lets `authority: dictionary` outrank every automatic name. It was a one-off UX experiment. The owner has declared it untrusted and it cannot cover people from Discovery or the historical catalog.
- **Owner review is in D1 and works.** The owner already picks between variants (Уиллис/Виллис, Буллок/Баллок) through the D1 admin name review ([person-name-review](../reference/domain/person-name-review.md)).

The owner's regression examples (Ridley Scott, Josh Brolin, Guy Pearce, Allison Janney; 이정범, 원빈, 이종필, 조재윤, a Thai cast name) all fail the same way: no authoritative source can provide a readable Russian name for a person nobody curated.

## Decision

### Owner direction on the card

The Product Owner approved on [AIR-747](https://trello.com/c/KJoj97xA) on 2026-12-01: the product direction (readable Russian names for every Person, dictionary retired, original names kept for identity and search only), the individual owner override and alternative spellings, a Cloudflare Workflow with Workers AI as automatic fallback, and the Canonical Person lifecycle (one human, one permanent Person; the role belongs to the credit). This record designs that direction. It is not the final disposition and grants no production operation.

### 1. One permanent Canonical Person (concept A: the `person` table becomes the human)

- One human is one `person` row with a stable, role-neutral, opaque id that is never reused and never derived from a name. The id of a newly created Person is minted from its first trusted external identity or, with none, from the first source record, so a replay mints the same id. The exact format is fixed by the schema card.
- The role belongs to the **credit**. Both roles of one human are two credits of one Person.
- A role/source record that is not the survivor of a merge stays resolvable: `person_redirect(from_id → person_id)` (like `film_redirect`) and a `person_legacy_ref(role_id → person_id)`. `person.role_id` stops being unique authority; it is kept for the surviving record and for diagnostics only. No second active authority: old ids resolve, they do not own state.
- A **merge** moves credits, aliases, external ids, localization sources and owner review to the survivor and writes an append-only `person_merge` ledger row (members, basis, evidence, time). Every moved credit, alias and source row keeps an `origin_person_id`, so a **split** restores the former Person with its own credits, ids, aliases and owner decisions. Merge and split are fenced writer operations with receipts and a revision bump, like the existing `mutatePerson` unit.
- The survivor is chosen deterministically (a trusted TMDB id, then a trusted Letterboxd slug, then the smallest id). A later `different` owner decision or a conflicting trusted key splits the merge.

### 2. Typed external identity with trust and provenance

`person_external_id` is the one table of Person identity keys. Schemes: `tmdb_person`, `imdb_nm`, `wikidata`, `letterboxd_person` (one slug per person page, whatever the role). Each row carries `trusted`, `conflicting` and provenance (source, how it was obtained, observed time). The schema card adds the missing partial unique index (`scheme, value` where `trusted=1 AND conflicting=0`), so one trusted key names one Person, as for Film.

A key is **trusted** when it comes from a source's own record for that human: a TMDB credit gives `tmdb_person`; TMDB `external_ids` for that id give `imdb_nm` and `wikidata`; a Letterboxd credit page gives `letterboxd_person`. A key learned the other way round (Wikidata P4985 → TMDB, P345 → IMDb, P6119 / P12383 → Letterboxd) is trusted when the forward and the reverse statements agree, and otherwise stored as untrusted evidence. Two different trusted values of one scheme on one Person are a `conflicting` pair and block any merge.

### 3. One resolver, extended; never by name or by AI

`canonicalPersons()` stays the single resolver. It becomes the writer's decision function as well as the read-time projection. Evidence that may link records:

1. `same_key`: any shared trusted key of any scheme above (not only Letterboxd and TMDB).
2. `external_bridge`: a TMDB person whose `external_ids` carry a Wikidata or IMDb key that equals the key already on another record, or a Wikidata statement agreeing as in section 2.
3. `co_credit`: the existing verified-Film evidence rule, unchanged.
4. `owner`: the owner's `same`/`different` decisions, unchanged.

A shared name, a transliteration, a Cyrillic spelling or a model output is never evidence. Ambiguity (`ambiguous_co_credit`, `conflicting_keys`, `owner_different`) stays a candidate. A person without a resolvable external identity is localized **as the source Person itself** and re-examined when new evidence arrives. Identity and localization levels are independent: an unresolved identity never blocks a provisional Russian name.

### 4. Normalized credits

`film_person_credit` stays the many-to-many table `(film_id, person_id, role)` with `ordinal`, extended with the credited character where the source gives it. Two records of one human credited in the same film and role collapse to one credit; a new `film_person_credit_origin(film_id, person_id, role, origin_person_id, source)` keeps each source's contribution, so cast order is preserved and a split returns exactly what each record contributed. A repeated import adds no credit and no Person (the unique keys and the resolver make creation idempotent). Existing rows reconcile into the new shape by the historical backfill.

### 5. Person enrichment is one unit per Person, inside the existing Catalog Enrichment Workflow (concept A)

- The existing event-driven Catalog Enrichment ([ADR 0211](0211-catalog-enrichment-producer.md), `catalog-enrichment-workflow.js`) gains a `person` scope. A Person unit is keyed `enrich:person:<person id>`: one enrichment result, one preferred name and one correction per human, not per role or source. It reuses the control row, scope table, lease, fence, receipts, retry classes and episode report ([ADR 0233](0233-catalog-enrichment-episode-report.md)). It needs no ChatGPT Scheduled Task, no manual run and no separate server.
- **Priority:** Persons credited on the current watchlist and programme first, then the catalog, then the accumulated backlog, then Persons created later. Background coverage of the whole backlog runs without a quota.
- **No external call on GET.** Readers only read D1. The read-side-effect baseline ([ADR 0107](0107-get-head-read-side-effect-boundary.md)) is unchanged.

### 6. Name policy: one preferred name, every credible variant kept

Sources, highest first: **owner** (D1 admin name review; never overwritten) → **external**: Wikidata `ru` label, then TMDB person `translations` (`ru`), then TMDB `also_known_as` entries in Cyrillic → **provisional AI transcription** → **historical** (a name that came from the retired dictionary, section 8) → missing.

- Identity first: the external lookups run on stored `tmdb_person`/`wikidata` keys (Wikidata P4985, P345, P6119, P12383 and TMDB `external_ids`), then on multilingual aliases and film-role evidence. An English name match is not required and not sufficient.
- **All available credible variants are stored**: Wikidata `ru` label and `ru` aliases (`skos:altLabel`), TMDB `translations` and `also_known_as`, each as a `person_alias` (`kind: name`) with provenance `{source, language, type: label|alias|translation|also_known_as, observedAt}`. Aliases deduplicate on the existing fold without losing a variant. The ADR promises the variants found in the chosen sources, not every spelling in the world, and does not claim a provider holds a specific variant before it is checked.
- **One preferred name.** Resolution reuses the Film mechanism of `src/localization-sources.js` ([AIR-368](https://trello.com/c/RxZ3aOQB)): one `person_localization_source` row per source, resolved by the order above. Re-enrichment never overwrites an owner choice, and a better external value replaces a provisional one automatically while the previous value stays an alias. Cyrillic alone never makes a variant verified; `reviewed` status means an owner decision.
- **Original name** is identity, alias and search evidence. It is not the permanent display fallback. A Person with no Russian name is shown as a visibly **pending** item (its original text marked "перевод ожидается") and is counted as a gap in the coverage metric.
- **Search and filters** match the original and every accepted alias. A filter holds the Person id, so a Bruce Willis spelled either way finds the same human and the same films.
- **Owner conflict across a merge.** When two merged records each carry a different owner-reviewed name, nothing is dropped and no value is silently chosen: both are kept as aliases, the preferred name is the most recent owner decision (the rule `canonicalPersons` already applies to owner pair decisions), and an `owner_name_conflict` item appears in the existing review queue for the owner to confirm.

### 7. Workers AI is the automatic fallback, with a bounded contract

- The call is the native `env.AI.run` binding inside a durable `step.do`. The model has no database access and does not control the Workflow.
- It runs only for a Person that has no owner name, no external Russian name and no result for the current input digest and prompt version. A Person that already has a sufficient Russian name never reaches the model.
- Input: stable Person ids, original name in its original alphabet, the language hint known from the source and a short credit context where needed. Output: compact schema-validated JSON `{id, ru, variants?}`. A response with a missing, extra, duplicated or reordered id is rejected for the affected items; they retry, the rest are written. Output is `provisional`, source `ai`, with `source_version = model + prompt version` and input provenance, never claimed identity or source. The model may suggest romanization variants for **search of external sources**; it never decides a merge.
- Batches are small and use shared instructions. Writes are idempotent (request id from the input digest) and checkpointed; transient failures retry with the existing backoff and only unfinished items repeat. Exactly-once inference is not promised.
- The model id, prompt and batch size are engineering configuration, not architecture. Candidates to compare on a small fixture set before rollout: Gemma 4 26B A4B (preferred), GPT-OSS-20B, Qwen3.8 27B. **Qwen3 30B A3B FP8 is retired by Cloudflare on 2026-11-20 and must not be used.** Replacing the model needs no domain-logic change. Quality is judged on Hangul, Chinese, Japanese, Thai and ambiguous names; price and model lifecycle are re-verified at implementation.
- Cost is measured, not capped. The 2026-12-01 estimate on the card (Gemma, about 100 input and 60 billable output tokens per Person: roughly $2.80 per 100,000 Persons) is arithmetic, not a measurement. The free Neuron allowance is not a throttle or a budget. Throughput is limited only by documented platform limits.

### 8. Retire the static dictionary and dictionary-derived authority

- Remove `data/person-names.json` from `build.mjs`, `PERSON_NAME_DICTIONARY`, `REVIEWED_PEOPLE` (including the hardcoded Chris Pratt), `admin/read.js`, `withVerifiedNames` and `scripts/snapshot-store.mjs`, and the dictionary Person writer path. Tests move to independent fixtures. The file is deleted only after the replacement is live. No new dictionary, manual list or D1-resident dictionary is introduced, and the old content is never imported again (a test asserts the absence of any runtime or build input of that file).
- Stored values that came from the dictionary (`authority`/`source` `dictionary`; alias provenance `dictionary`) are **demoted by one bounded, owner-approved backfill** to `historical`: they keep displaying as a provisional name and stay searchable aliases until an external name replaces them, and they lose all precedence. Genuine owner decisions (`authority: owner`), external provenance and identity are untouched. Nothing is mass-deleted before the replacement is ready.
- The old `people.json` and every R2/mirror path that carries Person names are inspected in the retirement card. The owner-review mirror stays an owner decision, not a second authority.

### 9. Delivery plan: atomic successor cards, none created by this record

Each is its own card with real prerequisites, tests, rollback and, where it writes production, its own owner-approved operation. This ADR authorizes none of those operations.

| # | Successor | One result | Prerequisite |
| --- | --- | --- | --- |
| S1 | Person and credits schema and repositories | migration (unique trusted key, `person_redirect`, `person_legacy_ref`, `person_merge`, credit origin), repositories, fences | this ADR Accepted |
| S2 | Resolver, merge and split | extended `canonicalPersons`, reversible merge/split writers with receipts | S1 |
| S3 | Offline proof and historical backfill | fixtures, offline reconcile of all legacy rows, a bounded plan; production apply is a separate approved operation | S2 |
| S4 | Standing writers stop creating duplicates | EPG, Discovery, TMDB credit writers resolve identity first | S2 |
| S5 | Person-scoped enrichment | external sources, aliases, Workers AI fallback, primary portrait, owner-review integration, telemetry | S1, S2 (S4 for new Persons) |
| S6 | Shadow, parity and cutover | readers and writers move to the Canonical Person, flags per the [flag lifecycle](../process/agent-workflow.md#feature-flag-lifecycle-plan-test-switch-remove) | S3, S4, S5 |
| S7 | Retirement | role records as authority, the dictionary, `people.json` and mirror paths, the demotion backfill | S6 |

Temporary compatibility projections carry an explicit retirement in S7. Film identity, predictions and ratings are unchanged. Primary portrait is in scope of S5; galleries, biographies and new pages are not. Film-title dictionaries are not touched.

```mermaid
flowchart LR
  src["TMDB / Letterboxd credits<br/>role + source records"] --> res["Resolver<br/>external id, bridge, co-credit, owner"]
  res --> person["Canonical Person<br/>one row per human"]
  person --> credit["Film-Person credits<br/>role on the credit"]
  person --> unit["Person unit<br/>Catalog Enrichment Workflow"]
  unit --> ext["External names<br/>Wikidata, TMDB"]
  unit -. "only when no usable Russian name" .-> ai["Workers AI<br/>provisional transcription"]
  ext --> names["Names and aliases in D1<br/>with provenance"]
  ai --> names
  owner["Owner name review"] --> names
  names --> view["Preferred name<br/>search and filters"]
```

### What this decision does not do

It adds no migration, code, flag, binding, Task, backfill, model call or production write. It does not change Film identity, predictions or ratings, and it grants no production activation. Accepted status authorizes implementation of S1–S7 in order, each production operation under its own approval.

## Alternatives considered

- **Identity model.** (A, chosen) evolve `person` into the human. (B) a new `canonical_person` layer above the role records: the old rows would stay active, a second authority that the owner ruled out. (C) keep the derived grouping and enrich per role record: the duplicated inference and the four corrections per human remain.
- **Runtime.** (A, chosen) Person units in the existing Catalog Enrichment Workflow. (B) a separate Person Workflow: a second lease, fence and status for no distinct need, since the scope table already gives a separate pacing. (C) ChatGPT Scheduled Tasks: forbidden for routine enrichment.
- **Name source.** AI only: cost and quality worse than a provider's own label, and no provenance. A static or D1-resident dictionary: rejected by the owner. External-first with Workers AI as fallback is chosen.
- **Rank of a historical dictionary name.** A historical value could rank below AI. It ranks above AI instead, so a hand-checked name is not replaced by a transcription; only an external name replaces it. This engineering default is reversible and does not need a separate decision.

## Consequences

- Each human is stored, enriched, corrected and searched once; a name fixed by the owner holds in every role and film. New duplicates are prevented by the writers, not cleaned afterwards.
- The identity model changes persistent state: a wrong merge matters. The evidence rules are unchanged and strict, merges are reversible, and conflicts are held, not resolved by choice.
- Provider coverage of Russian names is unknown until checked; AI output is provisional and visible as such. Coverage is reported as the share of Persons with an external, AI, historical or missing name, not as completed attempts.
- New cost: Workers AI tokens (measured per run) and more Wikidata/TMDB requests behind the existing shared upstream cooldown.
- The Finds actor/director filter and the watchlist grid move from role ids to Person ids behind redirects, in S6.

## Recovery and migration boundary

Code rollback does not revert D1 data. Merges and splits are reversible through the ledger and `origin_person_id`; the historical backfill and the demotion are separate bounded, owner-approved production operations with a readback. A held or unreadable authority marker fails closed as for every Film/Person write ([ADR 0099](0099-canonical-film-person-d1-authority.md)). No R2 fallback is added.

## Evidence

- **Direction:** [AIR-747](https://trello.com/c/KJoj97xA), owner entries of 2026-12-01 (including 23:21 Madrid, Canonical Person lifecycle).
- **Code read:** `src/domain/canonical-person.js`, `src/canonical-person-state.js`, `src/canonical-person-mutation-producer.js`, `src/canonical-dictionary-producer.js`, `src/sources.js`, `src/admin/read.js`, `build.mjs`, `migrations/0001_schema_v1.sql`, `0021_d1_glob_pattern_limit.sql`.
- **Not measured:** the number of Person rows, duplicates or missing Russian names in production (no census was run, none is needed for the direction); the availability of Russian values at Wikidata and TMDB for a given person; Workers AI quality, tokens and latency per model; current Workers AI pricing and model lifecycle at implementation.
- **Fixtures required by the delivery cards:** TMDB/Wikidata id lookup with a different romanization; Russian name versus original; Hangul, Thai and other non-Latin transcription; ambiguity that neither blocks a provisional name nor merges people; one person over verified roles and sources (Clint Eastwood from four records, one enrichment, one correction); namesakes and conflicting ids; late linking; split with restored source data; Bruce Willis (Уиллис/Виллис) and Sandra Bullock (Буллок/Баллок) as fixtures, never hardcoded in runtime; owner choice kept across re-enrichment; alias search; replay and concurrent import with no second effect; bounded batch response mapping; no AI call for a sufficient name; no dictionary input at build or runtime; no network call or write on GET.

## Follow-ups

The successor cards S1–S7 above, created by the Coordinator after this record is Accepted. Documentation to update with them: [film-person.md](../reference/domain/film-person.md), [canonical-person.md](../reference/domain/canonical-person.md), [person-name-review.md](../reference/domain/person-name-review.md), [person-identity-projection.md](../reference/domain/person-identity-projection.md), [d1-schema.md](../reference/data/d1-schema.md), [film-person-lifecycle diagrams](../architecture/film-person-lifecycle.md), the [scheduled-task/feature-flag contracts](../reference/feature-flags.md) if a flag is added, and a Person enrichment and retirement runbook.

## Affected records

| Record | Change on Acceptance |
| --- | --- |
| 0058, 0059, 0062, 0065 | The grouping becomes the stored, authoritative Person; the derived projection remains the proof engine and the read of the not-yet-migrated rows during S6 |
| 0009 | "Persons identified per role and source" is replaced by one Person with typed external ids; "never merge by name" is kept |
| 0099, 0126, 0130 | Person units resolve identity first; `person_mutation` gains merge/split and external-id lookup |
| 0211 (§3 Persons) | "Person-name localization is not part of this record" is replaced: Person units are in scope |
| 0224 | Film metadata unchanged; Person names get their own order (owner, external, AI, historical) with no English fallback for names |
| 0037, 0072 | The dictionary overlay for Persons is retired; the owner-reviewed overlay stays |

## Owner choices in this record

Direction choices are already recorded on the card (see above). No further material owner choice is open. The final ADR disposition (`Accepted`/`Rejected`, selected option, date and the Controller's recorded Approval source) is pending.
