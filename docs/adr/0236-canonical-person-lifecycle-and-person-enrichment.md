# ADR 0236: One permanent Canonical Person with normalized credits, a Person read model, and automatic Russian-first Person enrichment

**Status:** Accepted
**Date:** 2026-12-01
**Decision date:** 2026-12-03 (Europe/Madrid). Selected option: **A, Accepted**, the design and delivery graph reviewed at `3de184a`, with no additional conditions
**Approval source:** [Product Owner final disposition recorded by the Delivery Controller](https://github.com/vladimino/iptv-watchlist/pull/1207#issuecomment-7394943393). Independent architecture PASS: [review of 3de184a](https://github.com/vladimino/iptv-watchlist/pull/1207#issuecomment-7329941324)
**Related work:** [AIR-747](https://trello.com/c/KJoj97xA)
**Supersedes:** None. Revises the derived-only Person contract of ADR 0058, 0059, 0062 and 0065, and amends the affected parts of ADR 0009, 0037, 0072, 0099, 0126, 0130, 0211, 0214, 0219 and 0224 (see [Affected records](#affected-records)). Those records stay as history and now carry an `Amended by ADR 0236` line
**Superseded by:** None
**Amendment Accepted (AIR-1003, 2026-12-23):** two caps on the retries of the Workers AI fallback (decision 7), [amendment below](#amendment-accepted-2026-12-23-air-1003-two-caps-on-ai-retries) ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/2019#issuecomment-7998592168))
**Amended by ADR 0242:** Amended in part by [ADR 0242](0242-native-person-key-is-role-neutral-identity.md) (Accepted 2026-12-05; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1249#pullrequestreview-6203378154)): decisions 1, 2, 3, 11 and 12 (native identity from the record id, bridge evidence as link assertions, per-row rejection, native-closed detach, the simplified `0058`, revised S3 scope, cards S1b and S2b). The original acceptance and the unaffected scope stand; where the two differ, ADR 0242 governs those decisions
**Amended by ADR 0270:** Amended narrowly by [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) (Accepted 2026-12-21; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1842#issuecomment-7926648754)): decision 1, "never reused", now allows a Person id retired by a merge to return **only** through the exact undo (`reverts`) of that merge, to the same records; free detach, split and admission keep minting fresh ids
**Amended by ADR 0271:** Amended narrowly by [ADR 0271](0271-person-catalog-public-read-contract-and-person-pages.md) (Accepted 2026-12-22; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1872#issuecomment-7941082549)): decision 8, only its "no new pages" clause for portraits, so portraits appear on the public Person catalog and Person page
**Amended by ADR 0276:** Amended narrowly by [ADR 0276](0276-same-film-original-name-links-letterboxd-and-tmdb-person.md) (Accepted 2026-12-23; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1938#issuecomment-7973705137)): decision 3 (identity evidence): on one Film, in the same role, a single Letterboxd credit name equal to a single TMDB `original_name` links the two source Persons
**Amended by ADR 0296:** Amended narrowly by [ADR 0296 amendment 4](0296-owner-film-and-people-admin-with-platform-checked-person-names.md#amendment-4-accepted-air-1310-one-full-name-and-one-shared-film-merge-without-the-owner) (Accepted 2026-12-30; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2620#issuecomment-8235498019)): decision 3 (identity evidence): People with one full preferred or original name and one shared Film, in any role, are one human; a match on a stored alias only, two differing original names, or a name of more than 50 People does not merge them

## Context

Confirmed from the source and the contracts on 2026-12-01:

- **One human is several rows.** A Person row is role- and source-specific: `person:actor/<slug>`, `person:director/<slug>`, `person:tmdb_actor/<id>`, `person:tmdb_director/<id>`, `person:role/<text>` ([Film/Person contract](../reference/domain/film-person.md)). `person.role_id` is `UNIQUE`; `film_person_credit` is keyed `(film_id, person_id, role)`. One director-actor can be four rows.
- **The human is only derived.** `canonicalPersons()` groups those rows at read time (`same_key`, `owner`, `co_credit`) and stores nothing ([ADR 0058](0058-canonical-person-grouping.md), [reference](../reference/domain/canonical-person.md)). `person_external_id` has no unique index on trusted ids, unlike `film_external_id`.
- **Enrichment is per record and has no Person scope.** Localization is a `person_dimension` row per role record. The Catalog Enrichment orchestration is Film-shaped: `catalog_enrichment_scope.scope` allows only `rated`, `c3a`, `c3b`, `discovery`; `catalog_enrichment_member` and `catalog_enrichment_state` have `film_id` foreign keys and the due indexes are keyed by Film (`migrations/0047_catalog_enrichment.sql`). The existing key `enrich:person:<person id>` (`src/catalog-enrichment-units.js`, used at `catalog-enrichment-producer.js` for **creating a missing Person**) belongs to that creation unit. [ADR 0211](0211-catalog-enrichment-producer.md) says "Person-name localization is not part of this record"; [ADR 0224](0224-russian-first-catalog-metadata.md) covers Film metadata only.
- **Russian names come from a static dictionary.** `data/person-names.json` (868 entries) is bundled by `build.mjs` as `PERSON_NAME_DICTIONARY`, read by `src/sources.js` (`REVIEWED_PEOPLE`, plus a hardcoded `actor/chris-pratt`), `src/admin/read.js`, `withVerifiedNames` in `src/domain/canonical-person.js` and `scripts/snapshot-store.mjs`. The dictionary writer (`canonical-dictionary-producer.js`, `canonical-person-state.js`) lets `authority: dictionary` outrank every automatic name. It was a one-off UX experiment, is declared untrusted by the owner and cannot cover Discovery or historical people.
- **Owner review is in D1 and works.** The owner already chooses between variants (Уиллис/Виллис, Буллок/Баллок) through the D1 admin name review ([person-name-review](../reference/domain/person-name-review.md)).
- **Film posters have mechanisms to reuse.** The poster is a stored reference on the Film, written by a D1 conditional update under a verified identity and generation fence; a terminal "TMDB has no poster" answer is remembered in a negative index and retried by a bounded schedule ([ADR 0063](0063-catalog-poster-negative-index.md), [ADR 0179](0179-weekly-automatic-catalog-poster-retry.md)); a Russian-language poster is preferred when available ([ADR 0224](0224-russian-first-catalog-metadata.md)). Persons have no image at all.
- **The reverse Film↔Person navigation exists in storage only for the credits written so far.** `film_person_credit_by_person(person_id, role, film_id)` is the index; the canonical Film reader already returns a bounded per-role selection and reports it as a partial read (`creditsPartial`) instead of refusing; this is not a continuation or paging API ([AIR-656](https://trello.com/c/Gmp2zxKL), `src/canonical-catalog-reader.js`, `CREDIT_READ_CAP` per role), and the UI shows the top ten. No paged read exists per Film credit list or per Person. [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) decision 8 keeps every correctly identified credit and states that display selection is not a catalog limit.

The owner's regression examples (Ridley Scott, Josh Brolin, Guy Pearce, Allison Janney; 이정범, 원빈, 이종필, 조재윤, a Thai cast name) fail because no authoritative source can provide a readable Russian name for a person nobody curated.

## Decision

### Accepted design, not delivered runtime

This record is **Accepted as an architecture and delivery plan**. Nothing it describes is delivered: no migration, code, flag, binding, Scheduled Task, backfill, model call or production write exists because of it, and the current runtime (role/source Person records, the static dictionary, per-record localization) is unchanged until the cards of decision 12 deliver and the operations of decision 11 are separately approved and run. Reference pages that describe the current runtime keep describing it and carry a pointer to this record.

### Owner direction on the card

The Product Owner approved on [AIR-747](https://trello.com/c/KJoj97xA) on 2026-12-01: the product direction (readable Russian names for every Person, dictionary retired, originals kept for identity and search only), the individual owner override and alternative spellings, a Cloudflare Workflow with Workers AI as the automatic fallback, the Canonical Person lifecycle (one human, one permanent Person; the role belongs to the credit), a primary portrait per identified Person, and the global reverse filmography of every Person. This record designs that direction. It is not the final disposition and grants no production operation. The personal catalog of favourite people ("Мои звёзды", its UI, favourites membership, Person pages) is a later product flow and is out of scope; this ADR only keeps its data foundation global (decision 9).

### 1. One permanent Canonical Person (concept A: the `person` table becomes the human)

- One human is one `person` row with a stable, role-neutral, opaque id that is never reused and never derived from a name. A newly created Person's id is minted from its first trusted external identity or, with none, from its first source record, so a replay mints the same id. The format is fixed by S1.
- The role belongs to the **credit**. Both roles of one human are two credits of one Person.
- **A source record is a permanent identity fact, not a Person.** Each former role/source row (`person:actor/<slug>`, `person:tmdb_director/<id>`, …) becomes a `person_record(record_id, person_id, …)` row. `record_id` is the legacy id and never changes or disappears. `person_id` is the record's *current membership*, changed only by merge or split. `person_redirect(from_id → person_id)` keeps retired Person ids resolvable (like `film_redirect`). `person.role_id` stops being unique authority.
- **Merge and split change membership, not data.** Every evidence row (alias, external id, credit, localization source, portrait source, see decisions 4, 7, 8) is keyed by the `record_id` that contributed it and is never rewritten, copied or deleted by a merge. The `person_id` column on these rows is a denormalized, indexed copy of the record's current membership, updated in the same fenced batch as the membership change. Effective Person data is a deterministic projection of the member records' rows (deduplicated; ordering by source rank, then source ordinal, then `record_id`).
- **The `person_merge` ledger is append-only** (`merge_id`, parent chain, members, basis, evidence digest, time, `reverted_by`). It records the membership change, not the data. A **chain** of merges is a sequence of membership changes. A **split** names the records to separate; the remaining records are regrouped by the resolver from current evidence, and each separated record carries all of its own aliases, ids, credits, ordinals, characters, localization sources and portrait source back, **including rows imported after the merge**, because they were written against its `record_id`. A write that arrives for a merged Person always targets a `record_id`, so it lands on the right side of a later split.
- The survivor of a merge is deterministic (a trusted TMDB key, then a Letterboxd key, then the smallest id); stable ids and redirects survive split.
- **Person-level facts keep their scope.** A fact decided for a Person, not for one record, stores the `record_id` set it was made over (`scope`): an owner name review or preferred-name choice, an `ai` localization result (also keyed by its input digest), and any other Person-level decision. A canonical Person id alone is never treated as a `record_id`. On a **split**: a fact whose scope falls wholly inside one resulting Person goes with that Person; a fact whose scope spans both is **not transferred to either** and is never attributed to a survivor by default. It stays as history (the variants stay aliases of the records that contributed them), the owner name is not applied as preferred to either side, an `owner_scope_review` item asks the owner to re-apply it, and both Persons are re-armed so external and AI names are re-derived per Person. The same rule applies to a merge. Portrait sources are per record, so a portrait follows its record.
- Concurrency: merge, split and every evidence write assert the target Persons' `revision` and the authority marker generation in one fenced batch with a receipt, like `mutatePerson` today; a writer that loses the revision race re-plans from the new membership, never overwrites.

### 2. Typed external identity with trust and provenance

`person_external_id` is the one table of Person identity keys, keyed per contributing record. Schemes: `tmdb_person`, `imdb_nm`, `wikidata`, `letterboxd_person` (one slug per person page whatever the role). Each row carries `trusted`, `conflicting` and provenance (source, how it was obtained, observed time).

A key is **trusted** when it comes from a source's own record for that human: a TMDB credit gives `tmdb_person`; TMDB `external_ids` for that id give `imdb_nm` and `wikidata`; a Letterboxd credit page gives `letterboxd_person`. A key learned the other way (Wikidata P4985 → TMDB, P345 → IMDb, P6119 / P12383 → Letterboxd) is trusted when the forward and the reverse statements agree and otherwise stored as untrusted evidence.

**Evidence is not ownership.** Evidence rows stay per contributing record and are never constrained by one-owner uniqueness: the TMDB actor record and the TMDB director record of one human both legitimately carry `tmdb_person=190`, and after a merge both rows remain, with the same `person_id`. Uniqueness is enforced on a separate, single **ownership claim**: `person_key_claim(scheme, value, person_id, revision)` with `PRIMARY KEY (scheme, value)`, one row per trusted, non-conflicting key, held by the canonical Person. The claim is a pure function of the evidence: it exists iff every trusted non-conflicting evidence row of that `(scheme, value)` belongs to records of one Person.

- **Atomic recomputation.** Every evidence write, merge and split recomputes the claims of the affected `(scheme, value)` pairs in the same fenced batch (delete and re-insert from the evidence), asserting the Persons' `revision` and the marker generation. A concurrent admission that would give a key to a second Person fails the claim insert in that batch (the primary key), is re-planned from the new state and then resolves by `same_key` (the two Persons are one human) or, when the owner or conflicting keys forbid that merge, by the conflict path below. Competing canonical owners therefore never coexist.
- **Same human, repeated key** (two or more records of one Person with the same trusted key) is valid corroboration: all rows stay trusted, one claim. Corroboration is never demoted to satisfy an index.
- Two different trusted values of one scheme on one Person are a `conflicting` pair and block any merge.

**Same-key conflicts are reconciled, never split unconditionally.** An owner `different` between two records that share a trusted key cannot produce two Persons that both claim it. The key is marked `conflicting=1` on the **evidence rows of the competing records only** (same-human corroboration elsewhere is untouched), the claim is removed, the records stay in their current membership, and an `owner_key_conflict` item appears in the review queue with the evidence (this is the existing `owner_split_same_key` rule made explicit). The key regains trust only when the evidence is corrected. **S1/S2 implementation acceptance must verify** that, while the conflict is unresolved, the key cannot be silently re-claimed from the remaining corroborating evidence, and that a collision always resolves (by `same_key` merge) or is quarantined (as `conflicting`) and never drops evidence.

### 3. One resolver, extended; never by name or by AI

`canonicalPersons()` stays the single resolver. It becomes the writer's decision function as well as the read-time projection. Evidence that may link records:

1. `same_key`: any shared trusted key of any scheme above.
2. `external_bridge`: a TMDB person whose `external_ids` carry a Wikidata or IMDb key equal to one already on another record, or a Wikidata statement agreeing as in decision 2.
3. `co_credit`: the existing verified-Film evidence rule, unchanged.
4. `owner`: the owner's `same`/`different` decisions, unchanged.

A shared name, a transliteration, a Cyrillic spelling, a portrait or a model output is never evidence. Ambiguity (`ambiguous_co_credit`, `conflicting_keys`, `owner_different`) stays a candidate. A Person with no resolvable external identity is localized as the source Person itself and re-examined when new evidence arrives. Identity and localization are independent levels: an unresolved identity never blocks a provisional Russian name or a portrait.

### 4. Normalized credits, lossless

`film_person_credit` becomes a per-record, lossless table with an indexed effective view:

- Stored row identity: `(film_id, record_id, role, source, source_ordinal)`. It keeps the credit's own ordinal, the credited character where the source gives it, and the source value, so two credits of one record in one film and role (for example two characters) are two rows, and the original ordinals are never rewritten.
- **Effective credit** = distinct `(film_id, person_id, role)` over the member records; display order follows the deterministic projection of decision 1 and the existing `(film_id, role, ordinal)` display order is produced from it, not stored twice. A person credited as actor and director has two effective credits.
- A repeated import writes no new row and no new Person (unique keys plus the resolver). Existing rows reconcile into this shape through the historical backfill.
- No cap on stored credits: display selection (the top ten) is not a persistence limit ([ADR 0219](0219-discovery-film-enrichment-and-refresh.md) decision 8).

### 5. Person enrichment: one orchestrator, a typed contract

Person enrichment runs **inside the existing Catalog Enrichment orchestrator** (one control row, one lease, one control generation, one Workflow, one episode report), not a second scheduler. It adds typed durable state; it does not stretch the Film tables.

**Scope and state (additive migration, amending ADR 0219 decisions 1, 2, 3, 5, 9, 10 and 11).**
- Scope `person` is added to the scope table (the CHECK and the signal `kind` list are rebuilt by the S5 migration). Persons are not Film members: eligibility is "every Person row", discovered by a **bootstrap cursor** over `person` by id (indexed, bounded pages, resumable) plus event admission.
- New state keyed by Person: `person_enrichment_state(person_id, part, source, status, cohort, retry_at, due_since, revision, plan_epoch, …)` with parts `name` and `portrait`, the same status and failure classes as the Film state, its own partial due indexes ordered by `(cohort, COALESCE(retry_at,''), due_since, person_id, part, source)`. No `film_id` is overloaded.
- **Typed namespaces.** Receipt and unit keys are disjoint from the Film keys and from the creation unit: `enrich:person:<id>` stays reserved for creating a missing Person; Person enrichment uses `enrich:pn:<person>:name:<source>`, `enrich:pn:<person>:name:ai:<prompt version>` and `enrich:pn:<person>:portrait:<source>`, with new unit kinds in the closed set and the shared `catalog_enrichment_unit_generation` for the receipt history cap. The exact spelling is fixed by S5; collision with `enrich:person:` and `enrich:<film>:` is a test.
- **Signals (causal enqueue and re-arm).** New signal kinds `person_admitted` and `person_changed`, each with a cause digest, emitted by the writers that change the cause: a Person created (S4 writers, any origin), a credit added for a Film that is on a watchlist or programme (raises priority), a merge or split (bumps `plan_epoch`), a new external id, a changed source version, a model or prompt version change (re-arms AI-only Persons), a source recovery, the dictionary demotion (re-arms dictionary-only Persons) and an owner refresh. An owner name review needs no work and re-arms nothing.
- **Versioned atomic effect.** A unit result is committed in one fenced batch with the unit receipt and the state acknowledgment, guarded by the Person `revision`, `plan_epoch`, lease and control generation. A unit planned before a merge or split is refused as stale and re-planned onto the current membership; its result is never written for a merged-away Person.
- **Fair, indexed progress for new and historical people.** Cohorts: `live` (a Person credited on a watchlist or currently airing Film, derived at pick time), `new` (created or re-armed after activation) and `history` (the bootstrap backlog). `live` and `new` share the first tier, oldest first; `history` has the committed-unit entitlement of [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) decision 5 (engineering tuning, not a quota), so a new Person never waits behind the backlog and the backlog never starves. Selection pages the due indexes with keyset cursors; a failing item leaves the head by its `retry_at`.
- **Retry and refresh.** The failure classes and backoff of the Film state are reused (`transport`, `repairable`, `owner_required`). A Person whose best name is below an external value (AI or historical) or whose source answered "absent" keeps a durable `recheck_at` that advances with backoff and is also re-armed by the events above; this is a Person-scope policy and does not extend the "no time-based upstream refresh" rule of [ADR 0214](0214-film-metadata-per-field-provenance.md) decision 10, which stays for Films. Portrait refresh follows decision 8.
- **No blocking of Film work.** Person units use their own tables and indexes, a bounded share of a run, and never hold the Film due selection; a Person failure or a Person backlog cannot delay a Film item. Telemetry joins the episode report of [ADR 0233](0233-catalog-enrichment-episode-report.md): coverage by class (external, AI, historical, missing; portrait present, absent, failing), unique Persons versus legacy records, merges, unresolved and ambiguous Persons, new duplicates prevented, tokens and cost, retries and re-inferences.
- **No external call on GET.** Readers only read D1 ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).

### 6. Name policy: one hierarchy

**Preferred display name: owner → credible external → validated provisional AI → historical bridge → missing.** There is exactly this order everywhere (writer, reader, admin, search display).

- **Owner**: the D1 admin name review. Never overwritten by an automatic result.
- **Credible external**, in order: Wikidata `ru` label, TMDB person `translations` (`ru`), TMDB `also_known_as` in Cyrillic. Identity first: lookups run on stored `tmdb_person`/`wikidata` keys (and Wikidata P4985, P345, P6119, P12383), then multilingual aliases and film-role evidence; an English-name match is neither required nor sufficient.
- **Validated provisional AI** (decision 7): shown as provisional, replaced automatically by any external value.
- **Historical bridge**: a value that came from the retired dictionary. It is **not a source and not trusted**; it is a temporary display value so that a name is not blanked before a replacement exists. It never outranks external or AI, and it never suppresses an AI run: a Person whose only Russian name is historical and who has no external Russian name is enrolled for AI and enrichment like a Person with no name at all. When an AI or external value exists it becomes preferred and the historical value stays an alias with its provenance.
- **Missing**: the original text is shown marked as pending ("перевод ожидается") and counted as a gap. The original name is identity, alias and search evidence, never the permanent display fallback.
- Cyrillic alone never makes a value verified; `reviewed` means an owner decision. The `authority: dictionary` tier of `canonical-repository.js` / `canonical-person-state.js` is removed by S9.
- **All credible variants are stored** as `person_alias` rows (`kind: name`) with provenance `{source, language, type: label|alias|translation|also_known_as, observedAt}`: Wikidata `ru` label and aliases (`skos:altLabel`), TMDB `translations` and `also_known_as`. They deduplicate on the existing fold without losing a variant. The ADR promises the variants found in the chosen sources, not every spelling, and asserts no provider holds a specific variant before it is checked.
- **Search and filters** match the original and every accepted alias; a filter holds the Person id and resolves redirects, so either spelling of Bruce Willis finds the same human and films. The owner chooses any listed variant or enters their own in the existing editor.
- **Owner conflict across a merge.** When two merged records each carry a different owner-reviewed name, none is dropped: both stay as aliases, the preferred name is the most recent owner decision (the rule `canonicalPersons` already applies to owner pair decisions), and an `owner_name_conflict` item appears in the review queue.

### 7. Workers AI is the automatic fallback, with a bounded contract

- The call is the native `env.AI.run` binding inside a durable `step.do`. The model has no database access and does not control the Workflow.
- It runs only for a Person with no owner name, no external Russian name and no result for the current input digest and prompt version. A Person that already has a sufficient (owner or external) Russian name never reaches the model.
- Input: stable Person ids, original name in its original alphabet, a language hint where known and a short credit context. Output: compact schema-validated JSON `{id, ru, variants?}`. A response with a missing, extra, duplicated or reordered id is rejected for those items; they retry, the rest are written. Output is provisional, source `ai`, `source_version = model + prompt version`, with input provenance, never a claimed identity or source. The model may suggest romanization variants for searching external sources; it never decides a merge.
- Batches are small with shared instructions. Writes are idempotent (request id from the input digest) and checkpointed; transient failures retry with backoff and only unfinished items repeat. Exactly-once inference is not promised.
- Model, prompt and batch size are engineering configuration. Candidates to compare on a small fixture set before rollout: Gemma 4 26B A4B (preferred), GPT-OSS-20B, Qwen3.8 27B. **Qwen3 30B A3B FP8 is retired by Cloudflare (2026-11-20) and must not be used.** Quality is judged on Hangul, Chinese, Japanese, Thai and ambiguous names; price and lifecycle are re-verified at implementation.
- Cost is measured, not capped. The 2026-12-01 estimate on the card (Gemma, about 100 input and 60 billable output tokens per Person: roughly $2.80 per 100,000 Persons) is arithmetic, not a measurement. The free Neuron allowance is not a throttle or a budget.

### 8. Primary portrait: one effective image per identified Person

- **One effective primary portrait per Person**, shown in every role and film, obtained automatically for every identified Person, not only for favourites. A source reference with provenance and status, never an AI-generated image; no galleries, biographies or new pages.
- **Sources and precedence**: TMDB person `profile_path` first (the same provider, terms and attribution as the Film poster; stored as a reference, not a copy), then Wikidata `P18` resolved through Wikimedia Commons as a fallback. A Commons candidate is acceptable only with machine-readable license and attribution captured at acquisition from the Commons API (an unsupported or unknown license is stored as `unusable`, never displayed). Image sources and license/attribution terms are verified against the providers' current terms at implementation; the ADR asserts no licence outcome for any specific image. Wikidata P18 and TMDB `profile_path` are looked up from the Person's stored external keys, so a portrait follows identity and never creates it.
- **Storage and the poster mechanisms reused**: one `person_portrait_source` row per `(record_id, source)` with path/file reference, license and attribution fields, `source_version`, provenance and request id; the effective portrait is a projection (best-ranked source, then oldest, then `record_id`). Writes use the same D1 conditional-update, fence and receipt pattern as the Film poster. Quality preference, in order: a portrait with a validated license, then the source rank above.
- **Missing versus temporary failure**: a source's explicit "no image" answer is a terminal, remembered result (the poster negative-index idea of ADR 0063) re-checked only on its own events (a new external key, a changed source version) and by the bounded `recheck_at` of decision 5. A transient failure retries with backoff and **never removes a previously usable portrait**. A placeholder is shown when no portrait exists.
- **Independent of names**: a separate part (`portrait`) with its own unit and state; neither a name failure nor an ambiguous identity blocks it, and a portrait is never identity evidence.
- **Merge and split**: the portrait source rows are keyed by `record_id`, so merge picks the effective portrait from the members by rank and records its source, and a split returns each record's own portrait source; a separated Person never inherits another's portrait.
- **Read model**: the Canonical Person read returns `portrait {reference, source, license/attribution, status}` from D1; no network on GET. Portrait coverage is a separate metric (present, absent, failing, unusable).

### 9. The Canonical Person read model, including the complete reverse filmography

- A read model for the Canonical Person (preferred name and status, aliases for search, portrait, external ids and roles) served from D1, with redirects for old ids.
- **Global Person→Film traversal for every Person**, independent of favourites, the watchlist, the current programme or the display top ten ([ADR 0219](0219-discovery-film-enrichment-and-refresh.md) decision 8). An indexed, keyset-paginated, bounded read over the `(person_id, role, film_id)` credit index returns **distinct Films**, each carrying every role the Person had in it, including Films retained but not currently airing or not yet seen. A Person with an ensemble role beyond ten, or a very large filmography, is served in pages without a whole-read refusal, with an accurate partial-completeness report; this is the paged read prerequisite of ADR 0219 decision 8 made available per Person. No network call and no write on GET.
- The personal "favourite people" collection is a future flow: membership will be a separate fact referencing a Person id, never a second Person copy. Its UI, Person pages and "Мои звёзды" are not decided here.

### 10. Retire the static dictionary and dictionary-derived authority

- Remove `data/person-names.json` from `build.mjs`, `PERSON_NAME_DICTIONARY`, `REVIEWED_PEOPLE` (including the hardcoded Chris Pratt), `admin/read.js`, `withVerifiedNames`, `scripts/snapshot-store.mjs` and the dictionary Person writer path (S9). Tests move to independent fixtures. The file is deleted only after the replacement is active. No new dictionary, manual list or D1-resident dictionary is introduced and the old content is never imported again (a test asserts no runtime or build input of that file).
- Stored values from the dictionary (`authority`/`source` `dictionary`; alias provenance `dictionary`) are demoted by one bounded, owner-approved backfill (O5) to the **historical bridge** of decision 6: they keep displaying until replaced and stay searchable aliases, but lose all precedence and suppress nothing. The backfill re-arms those Persons (decision 5). Genuine owner decisions (`authority: owner`), external provenance and identity are untouched. Nothing is mass-deleted before the replacement is active.
- The old `people.json` and every R2/mirror path that carries Person names are inspected in S9; the owner-review mirror stays an owner decision, not a second authority.

### 11. Migration without a second authority: inert, delta-fenced, then one atomic transition

**Authority during the transition is explicit.** Until O3 the **legacy representation is authoritative**: the existing role/source `person` rows and credits, written by the existing fenced writers. The new structures (`person_record`, `person_merge`, `person_key_claim`, record-keyed evidence) are a **derived, delta-maintained shadow** of it. From O3 the new membership representation is authoritative, and the legacy shape is a compatibility projection maintained in the same batches until S9. At no time are there two writable authorities.

1. **Inert schema (S1, applied by O1).** New tables and columns only; no unique trusted-key claim is enforced (the claim table is empty and unused), no constraint that an existing duplicate legacy key could violate. Each legacy row maps 1:1 to a `person_record` and a Person.
2. **Writers keep the shadow current before the baseline (S4, before O2).** The existing fenced writers (and the S4 identity-first writers) maintain the `person_record` row and its evidence in the **same fenced batch** as the legacy write, so no committed legacy change is invisible to the shadow from that point. Ongoing Film work is not paused.
3. **Offline proof (S3).** The resolver groups all rows offline and proves a reconciliation plan: every duplicate trusted key is merged by evidence or marked `conflicting`.
4. **Baseline and causal delta (O2).** A bounded, version-fenced operation records a `canonical_revision` watermark, reconciles the rows up to it (merges through the ledger, claims recomputed) and then **processes the delta** (rows committed after the watermark) in bounded catch-up passes, repeated until the delta is empty. A stale read-only "zero duplicates" query is never the proof: validation re-runs against the live state at the final watermark.
5. **Shadow parity on the live reconciled data (V1, read-only).** The S8 harness (offline code) runs against the reconciled live schema and evidence and compares writers' and readers' answers with the legacy answers. Code delivery (S8) and the operation's acceptance (V1) are separate outcomes.
6. **Atomic authority transition (O3).** One fenced batch flips the authority and activates the claim enforcement, writers and readers, asserting that **no legacy write committed after the validated watermark** (a compare-and-swap on the revision watermark and the marker generation). A failed assertion means a writer committed in between: re-run the delta and retry. Only if writers outpace convergence may the operation use a bounded writer fence through the existing marker (`held`, fail closed), stated in the operation plan; it is the last resort, not the default.
7. **Rollback retains new writes.** After O3, every write goes to the new representation **and** the compatibility projection in the same batch, so reverting the authority mode (a generation-fenced batch) loses nothing: merges, claims, evidence and the credits written since are present in both shapes. Dropping a claim or an index is not a rollback. The stabilization window keeps the projection until S9 and O5 retire it.
8. **Person scope (O4)** is enabled only after O3, so enrichment never runs on a model that is not yet authoritative; the scope is `activated=0` until then. The bootstrap runs on the new membership.
9. **Retirement (S9, O5)** last; temporary compatibility projections carry their retirement here.

### 12. Delivery graph: code cards and production operations are separate outcomes

Accepted status authorizes implementation of the code cards in order with no extra Implementation GO ([authorization policy](../process/authorization-and-escalation.md#accepted-adr-authorizes-implementation)). Each **production operation** is its own operation-specific, owner-approved outcome, never folded into a code card.

| # | Kind | One result | Prerequisite |
| --- | --- | --- | --- |
| S1 | code | inert schema, repositories and fences (decision 11, step 1) | this ADR Accepted |
| S2 | code | extended resolver; reversible merge and split writers (dormant) | S1 |
| S3 | code | offline proof, fixtures, reconciliation plan and validation query | S2 |
| S4 | code | EPG, Discovery and TMDB writers resolve identity first (dormant) | S2 |
| S5 | code | Person scope, state, signals, bootstrap, names, aliases, AI fallback, owner-review integration, telemetry (dormant) | S1, S2 |
| S6 | code | primary portrait part (sources, license capture, projection) | S5 |
| S7 | code | Canonical Person read model: name, aliases, portrait, complete reverse filmography | S1, S2 |
| S8 | code | shadow and parity harness for writers and readers (offline) | S3, S4, S7 |
| O1 | operation | apply the inert schema | S1 |
| O1b | operation | apply the Person scope, state and signal migration (rebuilds the scope and signal CHECKs) | S5, O1 |
| O2 | operation | baseline reconciliation with the version-fenced causal delta (decision 11, step 4) | O1, S3, S4 |
| V1 | verification (read-only) | shadow parity on the live reconciled schema and evidence | O2, S8, S7 |
| O3 | operation | atomic authority transition: claim enforcement, writers and readers, with compatibility projection and rollback checkpoint | V1 |
| O4 | operation | activate the Person enrichment scope and its bootstrap | O3, O1b, S5, S6 |
| S9 | code | retirement of the dictionary, dictionary tier and legacy authority paths | O3, O4 |
| O5 | operation | demotion backfill, projection retirement and final cleanup | S9, O4 |

Film identity, predictions and ratings are unchanged. Film-title dictionaries are not touched.

```mermaid
flowchart LR
  src["TMDB / Letterboxd credits<br/>role + source records"] --> rec["Source records<br/>permanent identity facts"]
  rec --> res["Resolver<br/>external id, bridge, co-credit, owner"]
  res --> person["Canonical Person<br/>membership of records"]
  person --> credit["Film-Person credits<br/>lossless, per record"]
  person --> unit["Person units<br/>Catalog Enrichment Workflow"]
  unit --> ext["External names and portrait<br/>Wikidata, TMDB, Commons"]
  unit -. "only when no usable Russian name" .-> ai["Workers AI<br/>provisional transcription"]
  ext --> data["Names, aliases and portrait in D1<br/>with provenance"]
  ai --> data
  owner["Owner name review"] --> data
  data --> read["Person read model<br/>name, portrait, search"]
  credit --> read
  read --> films["Complete filmography<br/>distinct Films, all roles"]
```

### What this decision does not do

It adds no migration, code, flag, binding, Task, backfill, model call or production write. It does not change Film identity, predictions or ratings, and it grants no production activation.

## Alternatives considered

- **Identity model.** (A, chosen) evolve `person` into the human over permanent source records. (B) a new `canonical_person` layer above role records that stay active: a second authority, ruled out by the owner. (C) keep the derived grouping and enrich per record: the duplicated inference and four corrections per human remain.
- **Merge storage.** (Chosen) membership over permanent record-keyed evidence rows. (Rejected) copy data to the survivor with one `origin_person_id`: it cannot keep several origins of identical aliases, ids, sources and credits, and a split after later imports loses data.
- **Runtime.** (A, chosen) Person scope in the existing Catalog Enrichment orchestrator with typed Person state. (B) a separate Person Workflow: a second lease, fence and status for no distinct need. (C) ChatGPT Scheduled Tasks: forbidden. (D) stretching the Film tables with `film_id` stand-ins: rejected, the schema is Film-keyed and the creation key is taken.
- **Name source.** AI only, a static dictionary, or a D1-resident dictionary: rejected. External first with Workers AI as the fallback is chosen; the historical dictionary value is a display bridge only.
- **Portrait source.** TMDB profile first, Commons as fallback with a validated licence; AI images and a Letterboxd portrait are not used.

## Consequences

- Each human is stored, enriched, corrected, searched and pictured once; an owner fix holds in every role and film. New duplicates are prevented by the writers, not cleaned afterwards.
- Persistent identity state changes, so a wrong merge matters. Evidence rules stay strict, merges are reversible without data loss, conflicts are held and not resolved by choice.
- Provider coverage of Russian names and portraits is unknown until checked; AI output is provisional and visible as such. Coverage is reported as shares by class, not as completed attempts.
- New cost: Workers AI tokens (measured) and more Wikidata/TMDB/Commons requests behind the existing shared upstream cooldown.
- More schema work: the S5 migration rebuilds the scope/signal CHECKs and adds Person state; the evidence tables are keyed per record.
- The Finds actor/director filter and the watchlist grid move from role ids to Person ids behind redirects (S8, O3).

## Recovery and migration boundary

Code rollback does not revert D1 data. Merges and splits are reversible through membership and the ledger with no data copied or lost; the reconciliation, the demotion and the activations are separate bounded, owner-approved production operations with a readback, each with the rollback checkpoint of decision 11. A held or unreadable authority marker fails closed ([ADR 0099](0099-canonical-film-person-d1-authority.md)). No R2 fallback is added.

## Evidence

- **Direction:** [AIR-747](https://trello.com/c/KJoj97xA), owner entries of 2026-12-01 (names and variants, Workflows and Workers AI, Canonical Person lifecycle 23:21 Madrid, the [personal catalog horizon](https://trello.com/c/KJoj97xA#comment-6b0f4da1b53b210905b0934e) and the [primary portrait](https://trello.com/c/KJoj97xA#comment-6b0f513d35f58b58df0c5907)); independent review of 8b8cdb0 ([HOLD](https://github.com/vladimino/iptv-watchlist/pull/1207#issuecomment-7329698944)), answered in this revision.
- **Code read:** `src/domain/canonical-person.js`, `src/canonical-person-state.js`, `src/canonical-person-mutation-producer.js`, `src/canonical-dictionary-producer.js`, `src/catalog-enrichment-units.js`, `src/catalog-enrichment-producer.js`, `src/catalog-poster-weekly.js`, `src/sources.js`, `src/admin/read.js`, `build.mjs`, `migrations/0001_schema_v1.sql`, `0021_d1_glob_pattern_limit.sql`, `0047_catalog_enrichment.sql`.
- **Not measured:** Person rows, duplicates, missing Russian names or portraits in production (no census was run, none is needed for the direction); provider availability of Russian values and images for a given person; Commons licence mix; Workers AI quality, tokens and latency per model; current pricing and model lifecycle at implementation.
- **Fixtures required by the cards:** id lookup with a different romanization; Russian name versus original; Hangul, Thai and other non-Latin transcription; ambiguity that neither blocks a provisional name nor merges people; one person over verified roles and sources (Clint Eastwood from four records: one enrichment, one portrait, one name correction); namesakes and conflicting ids; **dictionary-only Person with no external Russian name: AI runs, the historical value becomes an alias**; Bruce Willis (Уиллис/Виллис) and Sandra Bullock (Буллок/Баллок) as fixtures, never hardcoded in runtime; owner choice kept across re-enrichment; alias search; replay and concurrent import with no second effect; bounded batch response mapping; no AI call for a sufficient name; no dictionary input at build or runtime; no network call or write on GET. **Merge/split:** identical aliases, ids and credits contributed by several records; chained merges; split after a later import and after a later owner review; owner `different` on a shared trusted key (reconciled as `conflicting`, never two owners of one key); key collision before and after claim enforcement; a duplicate legacy trusted key present at S1; replay and a writer losing a revision race; a stale Person unit refused after merge; two credits of one record, film and role (two characters) with original ordinals preserved. **Key ownership:** the TMDB actor and director records of one human both carry `tmdb_person=190` and, merged, both keep trusted evidence under one claim; competing canonical owners of one key never coexist; a concurrent admission of a key already claimed by another Person is re-planned (`same_key` merge or the conflict path); claims recomputed atomically across merge, split and replay; same-key duplicate evidence on one human is not demoted. **Scope across a split:** an owner name review, an AI result and a preferred choice made over records of both separated humans are attributed to neither, raise `owner_scope_review`, re-arm both Persons and never transfer silently; a decision wholly inside one side follows that side. **Transition:** a legacy writer committing between the baseline and the activation is caught by the delta and by the CAS; the legacy writers keep the shadow current with no Film pause; rollback after O3 retains the writes made since; O4 refused before O3; parity run against live reconciled data. **Orchestration:** typed keys do not collide with `enrich:person:` or Film keys; fair progress of `new` and `history` Persons under sustained live load; a failing Person item never hides independent work; re-arm on each event of decision 5. **Portrait:** one portrait for all roles; no portrait available (placeholder); transient failure keeps the old portrait; replay with no second effect; read from the Canonical Person; merge keeps provenance; split does not inherit another's portrait; unusable licence never displayed; separate coverage metric. **Reverse filmography:** a Person not in any favourites, current scope or watchlist; an ensemble beyond ten; more than 200 credits and a very large filmography paged with stable keyset cursors; one Film with two roles returned once with both roles; retained and unseen Films included; redirected ids; after merge and split; no network on GET.

## Follow-ups

The code cards S1–S9, operations O1, O1b and O2–O5 and the verification V1 above, created by the Coordinator after this record is Accepted. Documentation to update with them: [film-person.md](../reference/domain/film-person.md), [canonical-person.md](../reference/domain/canonical-person.md), [person-name-review.md](../reference/domain/person-name-review.md), [person-identity-projection.md](../reference/domain/person-identity-projection.md), [catalog-enrichment.md](../reference/domain/catalog-enrichment.md), [d1-schema.md](../reference/data/d1-schema.md), the [film-person-lifecycle](../architecture/film-person-lifecycle.md) and scheduling diagrams, the [feature-flag contract](../reference/feature-flags.md) if a flag is added, and a Person enrichment and retirement runbook.

## Affected records

| Record | Change on Acceptance |
| --- | --- |
| 0058, 0059, 0062, 0065 | The grouping becomes the stored, authoritative Person; the derived projection remains the proof engine and the read of not-yet-reconciled rows during S8 |
| 0009 | "Persons identified per role and source" is replaced by one Person over permanent source records with typed external ids; "never merge by name" is kept |
| 0099, 0126, 0130 | Person units resolve identity first; `person_mutation` gains merge, split and external-id lookup; the `dictionary` authority tier of the Person writers is removed |
| 0211 (§3 Persons) | "Person-name localization is not part of this record" is replaced: Person enrichment is in scope |
| 0214 (decision 10) | Unchanged for Films; Person scope has its own `recheck_at` policy (decision 5) |
| 0219 (decisions 1, 2, 3, 5, 9, 10, 11) | One producer gains the Person scope; new signal kinds; Person state beside Film state; the live/new/history fairness extends decision 5; additive Person migration in the schema-ownership and delivery graph; decision 8 is kept and its per-Person paged read is delivered |
| 0224 | Film metadata unchanged; Person names get their own order (owner, external, AI, historical bridge), with no English fallback for names |
| 0037, 0072 | The dictionary overlay for Persons is retired; the owner-reviewed overlay stays |

## Owner choices in this record

Direction choices are recorded on the card (see above). The final disposition is recorded: **A, Accepted, 2026-12-03**, by the Product Owner through the Delivery Controller ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/1207#issuecomment-7394943393)), with no additional conditions.

**Amendment, 2026-12-14 (O3 completeness is not a transition stop).** The Product Owner decided, recorded by the Delivery Controller on [AIR-764](https://trello.com/c/wrfVmBBM#comment-6b20695d0b4e13d632b1777a): historical losslessness against the pinned O2 facts, and a current legacy row that has no canonical row yet, do not block O3. A missing historic source does not delete the Person. A legacy-only current record or credit is admitted by the existing seed, idempotently, without guessing identity from a name and without recreating a historical credit that is no longer present in current data. Canonical-only rows stay. The difference is informational. One authority, unique key ownership, referential integrity, the generation compare-and-swap, rollback and consumer readiness stay binding. This admits incompleteness; it does not claim the rows were proved preserved. No new ledger. Approval source: that card comment. Decision date: 2026-12-14. The historical-bridge rank, the Commons licence handling and the cohort shares are engineering decisions with the stated safeguards. Accepted status authorizes implementation of the agreed scope on ready work items without a separate Implementation GO. It authorizes no production migration, backfill, activation, model or TMDB call, or other L2/L3 action; each operation of decision 11 stays its own owner-approved outcome.

## Amendment (Accepted 2026-12-23, AIR-1003): two caps on AI retries

**Status:** Accepted. **Selected option:** both caps as written here. **Decision date:** 2026-12-23. [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2019#issuecomment-7998592168).

**Problem.** Decision 7 says that rejected and unfinished items retry, with backoff, and gives no bound. A Person the model never answers usably is asked again for as long as the Person exists.

**Decision.** The retries of one Person for one input digest (model, prompt version and input) have two separate caps. Both count over the life of that input, not consecutively.

1. **5 unsuccessful answers.** The response is readable and well formed, and it does not settle the Person: low confidence, an invalid name, or the Person's id left out of an otherwise readable response (for a single Person, an empty array). A `ru: null` entry of the right shape stays the final answer it is today. The fifth closes the `ai` row as `complete_with_gaps` with reason `model_exhausted`.
2. **20 broken answers to a request for that Person alone.** A wrong or unknown id, prose, malformed or truncated JSON, a refusal, a content filter, an empty or unknown response shape, or an entry of the wrong shape. The twentieth closes the row as `complete_with_gaps` with reason `model_broken_exhausted`.

**What does not count.** A thrown model call (transport, platform, quota). A broken answer to a request for several Persons. In such a request, a reordered or duplicated entry (for a single Person, a response with only duplicated entries is broken and counts toward 20). These keep the backoff of decision 5 and, on their own, never close a row.

**Terminal state and re-arm.** A closed row has no `retry_at` and no `recheck_at` and is not asked again. A causal re-arm (decision 5) reopens the row as it does today. With the same input digest it is closed again without a model call. With a changed digest (name, input, model or prompt version) both counts start at zero. A model or prompt change therefore reaches a closed Person only through a re-arm. Rows that failed before the caps carry no counts and start at zero.

**Measurement.** The answered attempt number is kept on the row, and each run counts written answers by attempt and the two kinds of exhausted Person separately, so the owner can decide whether 5 can be lowered (for example to 2).

**Consequences.** Retries end, so the cost of a Person the model cannot answer is bounded. A provider format fault that breaks single-Person requests can close rows after 20 tries each; with the retry backoff of at most 6 hours that takes several days, during which the fault is visible in the logs and run counters. Recovery for rows already closed is a changed input or prompt version followed by a re-arm.

**Unchanged.** Everything else in decisions 5 and 7, and the lookups and portraits, which have no cap. No migration.

## Amendment (Accepted 2026-12-25): a stronger model after one refusal

**Status:** Accepted 2026-12-25. Option: stronger model after one refusal. Approval source: https://github.com/vladimino/iptv-watchlist/pull/2314#issuecomment-8075821723

**Problem.** Every retry of the AI fallback asked the same small model the same question, so a retry rarely changed the answer, and a `ru: null` of that model was final.

**Decision.**

1. The first ask of one input stays with the cheap model (`gemma-4-26b-a4b-it`). After an answer that does not settle the Person (null, low confidence, invalid name, omitted id or a broken response), the next ask of the same input goes to the stronger model, the first voice of the name check of ADR 0296 (`deepseek-v4.1-flash`, `reasoning_effort: "none"`).
2. A `ru: null` is final only from the stronger model. From the cheap model it counts as one unsuccessful answer and is retried with the backoff.
3. A row already closed as `model_null` or `model_exhausted` that the stronger model has not answered is asked exactly once more. An answer (accepted or not) closes it for good. A broken single-Person answer counts toward 20 and leaves it closed; a thrown call writes nothing. `model_broken_exhausted` rows are not reopened.

This amends the AIR-1003 amendment above in two places: "a `ru: null` entry of the right shape stays the final answer" now holds for the stronger model only, and a closed row is asked again once without a causal re-arm in the case of point 3.

**Unchanged.** Both caps (5 and 20) count over one input across both models. The input digest stays computed with the first model, so escalation does not start the counts again; the name's provenance records the model that actually answered. Stored state gets one token, `strong`, in `gaps_json`. No migration and no manual write.

**Consequences.** A Person the cheap model cannot name costs up to four requests to the dearer model. One Person AI step sends at most two requests (one per model).
