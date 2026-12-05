# Canonical Person — identities, aliases and roles

> **Accepted design, not delivered:** [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) (Accepted 2026-12-03) decides to replace this derived-only contract with a stored Canonical Person. The runtime this page describes is unchanged until its cards are delivered and the production operations are separately approved and run. Card S1 ([AIR-752](https://trello.com/c/zYq1m9RY)) added the inert stored schema (`migrations/0058_canonical_person.sql`, not applied) and the dormant repositories `src/canonical-person-store.js`; the derived-only resolver described below stays the runtime ([schema](../data/d1-schema.md#canonical-person-inert-schema-schema-v58-not-applied)). Card S2 ([AIR-753](https://trello.com/c/Bup7QFXQ)) added, also dormant and not bundled, the stored-evidence mode of the resolver and the reversible membership writers `src/canonical-person-membership.js` ([contract](canonical-person.md#stored-evidence-mode-and-the-reversible-membership-writers-card-s2-dormant)).

**Role:** active technical reference for the pure canonical Person contract, `src/domain/canonical-person.js`. Decision: [ADR 0058](../../adr/0058-canonical-person-grouping.md) (Accepted). Verified against the source on **2026-10-30**.

This is a **read model**, not a writer. The [person identity projection](person-identity-projection.md) calls it with records the caller already loaded. The Worker bundle includes both only as the `PersonIdentity` scope in front of the [person identity GET](../api/d1-catalog.md#person-identity). The enrichment projector, the site filters and the other catalog views do not load it. It writes nothing, merges nothing in storage, mints no stored id and redirects nothing. Storing humans, and pointing a page at them, stays separate work.

## Why

A Person record is role-specific and source-specific ([Film/Person contract](film-person.md)):
- `person:actor/<slug>` and `person:director/<slug>` are Letterboxd records;
- `person:tmdb_actor/<id>` and `person:tmdb_director/<id>` are TMDB records;
- `person:role/<text>` holds credit text only.

One human is therefore stored once per role and once per source. Watchlist Films carry Letterboxd credits, and catalog Films carry TMDB credits; a watchlist Film can carry both. The contract groups records into **canonical humans** and says on what evidence. The [person identity projection](person-identity-projection.md) reads one human instead of up to four records.

## Input

`canonicalPersons({persons, credits, films, decisions})`. Every field is optional, and every array is read, never changed.

| Field | Shape | Notes |
| --- | --- | --- |
| `persons` | Lifecycle `personView` records: `id`, `original`, `aliases` (`kind: name`), `localization`, `localizationConflicts`, `roleLinks` | A caller holding D1 rows passes the `person_alias` names and the `person_dimension` localization in the same shape |
| `credits` | `{filmId, personId, role}`, with `role` `actor` or `director` | Duplicates count once |
| `films` | Lifecycle view Films, or `{id, verified}` | `filmVerified(film)`: exactly one trusted, non-conflicting `tmdb` or `tmdb_tv` identity, or a `tmdb:`/`tmdb_tv:` canonical identity, and not rejected |
| `decisions` | `{personIds: [a, b], verdict: 'same' \| 'different', at, basis}` | The owner's decisions. The [AIR-126](person-name-review.md) `roleLinks` on a record count as `same` decisions with their own time |

`withVerifiedNames(persons, dictionary)` projects the `verified` entries of `data/person-names.json` onto the records first, offline:
- A verified name becomes a `reviewed` localization with `authority: dictionary`. The replaced name stays a name alias.
- A record whose name the owner reviewed keeps it. The dictionary value is held in `localizationConflicts` with reason `owner_kept`, as in AIR-126.
- `provisional` entries change nothing. The function returns new records.

## Accepted names

`personNames(person)` lists every name a record is known by:
- the original credit text;
- each `kind: name` alias;
- a `reviewed` or `provisional` localization.

These are the names the D1 review queue (`d1PersonReview`; its HTTP route `GET /api/d1/persons/review` is retired, [retired views](../api/d1-catalog.md#retired-views)) uses. A value held back by reviewed precedence is not an accepted name.

Names compare after `personFold`, the folding of the admin query library and of AIR-126. It strips Latin diacritics, reads `ё` as `е`, folds case in both alphabets and turns punctuation into spaces. The D1 queue compares with SQLite `lower()`, which folds ASCII only, so the contract finds the same matches and a few more (see the evidence).

## Grouping

`personKey(id)` names the identity authority behind a record:
- a Letterboxd record → `letterboxd:<slug>`;
- a TMDB record → `tmdb:<id>`;
- a `person:role/` record has no key.

Groups form in three steps. Each step does not depend on input order.

1. **`same_key`.** Records of one source key under different roles are one human. A Letterboxd slug is one person page whatever role it is credited in, and a TMDB person id is one TMDB person.
2. **`owner`.** An owner `same` joins two groups, and an owner `different` forbids a join:
   - For one pair, the later decision wins. At an equal time, or with no time, `different` wins. Two entries of one verdict at an equal time are one decision told twice: an explicit decision is kept over a role link, then the smaller basis text, so the recorded provenance never depends on input order.
   - A `same` that would join two groups the owner already called `different` is refused as `invalid_decision`.
   - The owner cannot split one source key. Such a `different` is reported as `owner_split_same_key`, and the key stays one human.
3. **`co_credit`.** A Letterboxd group and a TMDB group join when both hold:
   - On at least one verified Film, a Letterboxd record and a TMDB record of the two groups are credited in the same role under one accepted folded name, and each is the only record of its source credited there under that name.
   - Each of the two groups has such evidence with no other group.

   Names compare per credited record, not over the whole group.

Pairs with evidence that do not join become **candidates**, never links:

| Reason | When |
| --- | --- |
| `ambiguous_co_credit` | A group has evidence with more than one group, or on one Film and role two records of one source share the name |
| `conflicting_keys` | The join would put two different keys of one source into one human |
| `owner_different` | The owner refused the join |
| `name_only` | A Letterboxd human and a TMDB human share a name with no evidence: no shared verified Film, for example namesakes on a remake and its original |
| `same_name` | Two humans of one source share a name: namesakes, or a person stored under two slugs |

## Output

`{version, totals, humans, humanOf, candidates, issues}`. All lists are sorted.

| Field of a human | Meaning |
| --- | --- |
| `id` | `human:letterboxd:<slug>` from the smallest Letterboxd key, else `human:tmdb:<id>`, else `human:record:<rest of the record id>` |
| `formerIds` | The ids the other member keys would have alone. A TMDB-only human that later gains a Letterboxd key keeps its old id here, so a reader that stored it still finds the human |
| `memberIds`, `roles` | Every member record, kept as is, and the roles of the records and their credits |
| `externalIds` | `letterboxd_person` and `tmdb_person` keys with the records that carry them |
| `original` | The first original credit text, Letterboxd records first |
| `preferred` | The highest-ranked localization of any member: owner review, then other reviewed (dictionary), then provisional. Ties go to Letterboxd before TMDB, then to id order. `status: missing` with `value: null` when no member has one |
| `nameConflicts` | Other names of the same rank that differ after folding. They are kept, never dropped |
| `aliases` | Every other accepted or held name of every member, with the records and origins it came from |
| `links` | Why the members are one human: `same_key` (the key), `owner` (time, decision or role link, reason), `co_credit` (records, Films, roles and folded names) |
| `credits` | The `{filmId, role}` pairs of all members |

`humanOf` maps each record id to its human. `issues` reports invalid, duplicate or unknown records, credits and decisions, sorted; nothing is guessed from them. A record id supplied twice counts once when the copies are identical (key order aside). When they differ, the id is left out entirely, with its credits and decisions, and reported as `duplicate_person` with `conflicting: true`: no rule could choose a copy without depending on input order, and nothing is joined on a record in doubt. `totals` counts records, humans, joined humans, links by basis, candidates by reason and issues.

## Invariants

- **Non-destructive.** Every member record, name and key stays in the output. A later owner `different` splits a join, and each part gets back its own id and data.
- **Deterministic.** The same input in any order gives the same output, including owner entries of one verdict at one time and conflicting copies of one record.
- **Evidence or owner.** A name never joins two keys on its own; only a verified Film or the owner does ([ADR 0009](../../adr/0009-canonical-film-person-identity.md)).
- **Reviewed precedence.** An owner review is never replaced by a dictionary or automatic name, and a reviewed name never by a provisional one.

## Not in this contract

- No stored human, owner decision or D1 table of either. The [person identity projection](person-identity-projection.md) is the consumer reference over this grouping. One GET loads a bounded neighborhood and calls that projection ([ADR 0062](../../adr/0062-d1-person-identity-read.md)). The Finds actor and director filter reads that GET and does not store a human ([ADR 0065](../../adr/0065-finds-person-filter-d1-read.md)). Persisting humans or decisions stays separate work.
- No fetching of credits. Films without TMDB credits in D1 give no coCredit evidence until a separately approved credits step adds them; this includes the watchlist Films added after AIR-286.
- No decision UI in this contract. The owner name form is [`POST /api/admin/people/<id>/name-review`](../api/admin.md#person-name-confirmation-post-apiadminpeopleidname-review) ([AIR-54](https://trello.com/c/yKtj1ahy)). It can store `roleLinks` on the review object. A caller that passes those records still counts the links as `same`. The identity GET and the Finds filter do not load `admin/owner-reviews.json`, so a saved link does not by itself change that grouping, and it does not replace a role id.

## Stored-evidence mode and the reversible membership writers (card S2, dormant)

Delivered by [AIR-753](https://trello.com/c/Bup7QFXQ) under [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) decisions 1 to 3. **Nothing here is runtime:** the writers (`src/canonical-person-membership.js`) and the planners (`src/domain/canonical-person-membership.js`) are imported by no Worker module and are not bundled (a test pins this), and the writers need the S1 schema, which is applied only by card O1. The extended resolver `src/domain/canonical-person.js` is part of the bundle already, but its new evidence mode is opt-in: the derived-only call `canonicalPersons({persons, credits, films, decisions})` above keeps its output for every legacy input (`tests/canonical-person.mjs` runs the unchanged legacy expectations); only a caller that passes `externalIds` gets the evidence mode and its additive output.

### The resolver in stored-evidence mode

`canonicalPersons({..., externalIds})` selects this mode when `externalIds` is passed (an empty array counts). `externalIds` are the per-record rows of `person_record_external_id`: `{recordId, scheme, value, trusted, conflicting?, obtained?}` with `scheme` one of `tmdb_person`, `letterboxd_person`, `imdb_nm`, `wikidata`.

- A record is its own node. The key a record's own id carries (`tmdb:190`, `letterboxd:<slug>`) is **implied evidence** unless an explicit row for the same record and key says otherwise, so a quarantined key does not keep joining the records its id would have joined.
- Links come only from a shared **trusted, non-conflicting** key, applied key by key in a fixed order (scheme order above, then value), so the grouping is a function of the evidence and never of input order:
  - `same_key`: the linking rows were obtained from the source's own record (`credit`, `legacy`, `owner`);
  - `external_bridge`: at least one linking row was obtained through `external_ids` or a verified `bridge`;
  - then the existing `owner` and `co_credit` steps, unchanged.
- Two different trusted values of one scheme on the joined humans are a **clash**: the join is not made and the pair is a `conflicting_keys` candidate (generalizing the old one-Letterboxd-one-TMDB check to every scheme).
- A key with **any** conflicting row is **quarantined as a whole**: it links nothing, whatever the corroborating rows say, and is reported as a `conflicting_keys` candidate with `quarantine: true` and `keys`. Each human lists its `quarantinedKeys`.
- An owner `different` between two records that share a trusted key is the issue `owner_key_conflict` (names the key); the records stay apart. The derived-only mode keeps `owner_split_same_key`.
- A name, a transliteration, a portrait or a model output is never evidence. Ambiguity stays a candidate. Evidence for an unknown record, an unknown scheme or an empty value is the issue `invalid_external_id` and is never guessed.
- Additive output: `links` totals gain `external_bridge`, a link carries `key` and `obtained`, and a human carries typed `externalIds` and `quarantinedKeys` in this mode.

### Pure planners

`src/domain/canonical-person-membership.js`, no I/O: `chooseSurvivor` (a trusted TMDB key, then a Letterboxd key, then the smallest id), `planMerge` (bounded to `MERGE_PERSON_CAP` = 8 Persons and `MERGE_RECORD_CAP` = 96 records, fails closed; the caps are derived from the D1 limits of 60 statements and 100 bound parameters per batch); there is deliberately no chain planner (see the S3 boundary below), `planSplit` (at most `SPLIT_GROUP_CAP` = 6 new Persons; the separated records are regrouped by the resolver, so records that are still one human stay together; a trusted key shared between a leaving and a staying record refuses the split), `mintSplitPersonId` (a fresh id derived from the split's identity and records, never a retired id) and `planFactScopes`.

`planFactScopes` implements "Person-level facts keep their scope": a fact (`owner_name`, `owner_preferred`, `ai_localization`, `person_decision`) whose record scope falls wholly inside one resulting Person goes with that Person; a fact spanning several is transferred to **none**, stays as history, re-arms every Person it touches and, for owner kinds, yields an `owner_scope_review` item; a fact wholly outside the change is untouched. S2 stores no Person-level fact (their tables belong to card S5): `splitPerson` returns this plan as `scopes`.

### Writer and receipt contract

Four dormant commands, each ONE D1 batch (the [AIR-367 pattern](film-person.md)), each carrying the commit-time proofs of the S1 repositories: the Film/Person marker is `d1`/`open` at the generation read, the `revision` of **every** Person it touches, the person authority `generation` and `mode`, the Persons exist and are not redirects, the caller's `guards` (applied by **all four** commands, on first application and on replay; what a guard proves, for example the authenticity of an owner-attributed quarantine or correction, is the caller's responsibility and no new authority is created here). A batch that proves false rolls back whole (`film_person_revision_conflict` for a lost revision race, `film_person_precondition` for any other false proof). Every touched Person's revision is bumped. A `receiptMark` adds the same atomic receipt tail as `writeRecordEvidence`; its target is the survivor of a merge, the Person that was split, or the lowest id among the Persons a quarantine or correction touches.

**One identity decision, from stored evidence.** `mergePersons` does not take its basis or evidence on trust. It reads the stored rows of the listed Persons (every explicit key row with trust, conflict and origin, names, and for `co_credit` the credits and the verified state of each Film) and runs the single resolver in evidence mode over exactly that. A key a record id merely implies is **not** evidence in a writer (`impliedKeys: false`).

The proof is not local: a key is quarantined as a whole, a trusted key held by a record outside the set is a join the decision must not ignore, and a co-credit is unique only if the decided record has **exactly one partner across all of its verified Film/role slots**. The **neighbourhood is derived from the candidate evidence, never from the links already accepted**: every `(scheme, value)` of every key row of the decided records and, for a `co_credit` merge and for every split, **every** `(film_id, role)` slot the decided records are credited in, including slots only one decided record holds (an outside partner there makes the link ambiguous). The other holders are read by indexed lookups driven from one JSON list (`json_each` joined on `(scheme, value)` and `(film_id, role)`; never the catalog) and fed to the same resolver together with their own other rows. A neighbourhood beyond the caps (`NEIGHBOR_RECORDS_CAP` 24, `NEIGHBOR_PERSONS_CAP` 12, `KEY_ROWS_CAP`, `PAIR_ROWS_CAP` 400 slots) is refused with `film_person_bounded`: an incomplete proof is no proof. A `co_credit` decision inside a densely credited cast is therefore an **explicit prerequisite of card S3** (offline reconciliation), not a partial answer here. A neighbour the resolver would **join** to a decided record is never absorbed: a merge is `person_merge_unproven` (the set is incomplete), a split `person_split_unproven`.

**Read order and fence.** Holders are discovered first, then the **revision** of every holding Person is read, then their evidence, so the evidence read is never newer than the fence it is judged by: a legal S1 write after the revision read bumps that revision above the fenced value and fails the batch (tested with an actual S1 write injected at each read). What was not read is fenced in the batch: the **exact set of holder tuples** `(scheme, value, record_id, person_id)` and `(film_id, role, record_id, person_id)` (the count AND every read tuple, so a holder that was replaced or moved to another Person by a legal merge or split fails the batch even with unchanged cardinality) and the revision of every outside Person that holds one. The listed Persons are fenced by revision and by their key rows asserted exactly (trust, conflict, origin); alias and credit **counts** are only a cheap secondary check, the revision is the fence. The verified/unverified state of **every candidate Film** (all Films of the decided records' credits, not only those of accepted links) is asserted in one statement. Evidence that changes between read and commit fails the batch (`film_person_precondition`).

**Ledger evidence digest (ADR 0236 decision 1).** `person_merge.evidence_digest` is the digest of the actual decision evidence: the basis, the listed Persons, the links the resolver found, every key row and outside row and credit it was judged against, the verified Films and the fenced revisions; for a split also the resulting grouping. Two different factual grounds for the same membership change therefore have different digests. The identity of a **command** (for a replay) is its stable id, kind, basis, the listed Persons and the durable `person_merge_member` rows (for a split the Person, the separated records and `reverts`); it is checked from those, not re-derived from the digest. The 0058 column and constraint are unchanged.

**Owner decisions before S5.** `owner` is not a basis a writer can prove: an owner decision is authenticated by the owner-review authority and stored in the Person-level fact tables of card S5. Until that exists a writer refuses any `decisions` input with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed; `MERGE_BASES` are `same_key`, `external_bridge` and `co_credit`. The pure resolver still models owner `same` and `different` decisions, and the derived read projection keeps honoring the existing [AIR-126](person-name-review.md) role links exactly as before. What is gated: an owner `same` decision with no shared key or verified co-credit cannot be written as a merge, and an owner `different` decision is honored only through the guarded `quarantineKey` / `splitPerson` commands (a key conflict, a split). S3 (offline reconciliation) and S4 (identity-first writers) must therefore **report every owner `same` decision they cannot honor as pending** and must not declare completion or silently admit past it; the owner decision writer itself is the acceptance of S5 (recorded on the cards, not only here). `splitPerson` regroups the separated records by the same resolver over their **complete** current evidence (keys, including a conflict on a staying record or an outside Person, which quarantines the whole key before any shared-key judgement; credits on verified Films) and fails closed with `person_split_unproven` when an outside record would join a separated one.

`owner` is not a basis a writer can prove: an owner decision is authenticated by the owner-review authority and stored in the Person-level fact tables of card S5. Until that exists a writer refuses any `decisions` input with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed; `MERGE_BASES` are `same_key`, `external_bridge` and `co_credit`. The pure resolver still models owner decisions. `splitPerson` regroups the separated records by the same resolver over their **complete** current evidence (keys, including a conflict on a staying record or an outside Person, which quarantines the key for the whole key; credits on verified Films; the other holders of the keys and credits the links stand on) and fails closed with `person_split_unproven` when an outside record would join a separated one or the grouping changes once the other holders are read.

**Replay contract.** A decision is identified by its stable id. A consumed decision is never applied again, whatever the membership is by then. The replay is itself a fenced batch: it carries the marker proof, the authority assertion and the caller's `guards`, and asserts the consumed decision's exact stored content (ledger row, every member row, or the byte-identical event); it writes nothing and bumps no revision. The stable identity of a merge or split includes the command: `evidence_digest` is the digest of the command (kind, basis, listed Persons; for a split the Person, the separated records and `reverts`), so the same id with another command is `person_merge_id_reused` even where the membership matches. Because it bumps no revision the S1 receipt tail cannot settle on it, so a replay that carries a `receiptMark` is refused with `person_decision_consumed`: the caller abandons that receipt as already consumed instead of leaving it pending behind a false success. Stored events are written in canonical text (`stableJson`, also used by the S1 writer), so SQL equality of an event is semantic equality. Receipt reconciliation is the caller's: a receipt refused as consumed is abandoned by the caller, the writer never settles it.

| Command | Does | Replay |
| --- | --- | --- |
| `mergePersons` | Membership change of 2 to 8 Persons (more is refused, see the S3 boundary) into the deterministic survivor: `person_merge` row (parent = newest ledger row of the set, fenced in the batch), `person_merge_member` per moving record, the denormalized `person_id` of every evidence row follows its record, claims of the keys of the set are deleted and recomputed from the evidence, retired ids get `person_redirect` (earlier redirects are repointed, so a chain stays one hop). Refused unless the stored evidence proves one human by the claimed basis (`person_merge_unproven`: a quarantined key, two different trusted values of one scheme, an unverified Film or a bare name prove nothing). | Keyed by `mergeId` (the stable identity of the decision). Same content: proven no-op (see the replay contract), so a merge undone by a split is never re-applied. Other content: `person_merge_id_reused`. A receipt on a replay: `person_decision_consumed`. |
| `splitPerson` | Separated records leave a Person; each regrouped group becomes a NEW Person (`person:h/...`, `role_id` = id) with its records, aliases, ids, credits, ordinals and portrait evidence, **including rows imported after the merge** (they were written against the record id). The original Person keeps its id and its redirects. `reverts` writes `reverted_by` once on the merge it undoes. Refused when a trusted non-conflicting key would end up on two of the Persons (`person_split_shared_key`): quarantine first. | Keyed by `splitId`; same rule as merge. |
| `quarantineKey` | One batch across all Persons holding the named rows: the key is marked `conflicting` and untrusted on **those rows only**, the claim is removed, a conflict event (the S1 event shape, so a redelivery of the same source observation counts once) is appended to each row's history. Corroborating rows elsewhere are untouched and can never re-claim the key. | A row whose history already holds the event: no-op. |
| `correctKeyConflict` | The single causal correction command, below. | Keyed by `correctionId`. |

Claims are a derived shadow, native first ([ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md), card S1b): every claim-writing batch recomputes them from the evidence with the one holder function `holderSql` (`claimStatements`/`claimsOfKeys` in `src/canonical-person-store.js`): the native holder is derived from the `person_record` ids themselves, so a record admitted with no explicit evidence row (alias or credit only) already holds its native key; the stored claim carries its holder's own revision; inside one multi-record batch every record is admitted first and the native keys of the admitted records are given to their native holder before any evidence row is written, so the result does not depend on the order of the records, and asserts the person authority generation and `mode` it read. No command writes the legacy `person_external_id`, `person_alias` or `film_person_credit`, changes an authority marker, calls a model, TMDB or an external service, or runs from a route, job or Task.

### The causal correction command

S1 stores a conflict and its evidence and never clears it: `writeRecordEvidence` still rejects `corrections`. Only `correctKeyConflict` makes a quarantined key trusted again, and only when the decision is:

- **Stable.** `correctionId` identifies the decision (an owner review, a verified source observation), never an invocation; `at`, the revision and a retry do not enter it. A consumed correction is a replay and never applies again, even while a **later** conflict on the same key is open. The same id with another content is `person_correction_id_reused`.
- **Causal.** It names `conflictGeneration`, the number of (record, conflict event) **pairs** ever recorded for the key (`readKeyConflict`, monotonic): the same observation first delivered to another record is a new pair, so a correction planned before it is `person_correction_stale`. The batch proves the conflict is open, the generation is that number and the id is not consumed. A correction first delivered after a newer conflict opened is `person_correction_stale`, writes nothing and restores no claim.
- **Complete and bounded.** It resolves **every** conflicting row of the key (`person_correction_incomplete` otherwise), saying per row whether the record's key is trusted again. Trusted rows may belong to one Person only (`person_correction_spans_persons`): two Persons that share a trusted key are one human and are merged first, or a row is distrusted.
- **Lossless.** The decision is appended to each row's `provenance_json` events; the conflict event stays. The claim is recomputed in the same batch as a pure function of the evidence. An explicit correction is not undone by old source evidence: the S1 writer (`writeRecordEvidence`) no longer flips the trust of a row that carries a correction event, and a replay of such a re-observation is accepted as a no-op; a genuinely new **conflict** is still stored and opens a new generation.

Acceptance sequence covered by `tests/canonical-person-membership.mjs`: C1, R1, C2, repeat R1 with a new revision and time (no-op, C2 stands, no claim); a late first-delivered correction for C1 while C2 is open (stale); repeat C1 after R1 (never reopened); a new R2 for C2 (applies); a concurrent conflict that lands between plan and commit (the in-batch generation proof fails).

### ADR 0242 revision: S1b delivered, S2b pending (AIR-777)

[ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md) (Accepted 2026-12-05) amends the contract above. **S1b** ([AIR-777](https://trello.com/c/Cq77w5Bf)) changes the schema and what the dormant S1/S2 code needs to stay compatible with it; **S2b** ([card](https://trello.com/c/BnDtKCq3)) changes the resolver and the command semantics. Still dormant and unapplied; no production operation.

| Area | S1b (delivered with the revised unapplied `0058`) | S2b (not yet) |
| --- | --- | --- |
| Authority | The independent `claims` column and its CHECK are gone; the one switch is `mode`; every guard and assertion uses generation plus `mode` | none |
| Native identity | `nativeKeyOf`, `isNativeRow`, `nativeSql` (one function in JavaScript and SQL, proven equal); a native row is always trusted and never conflicting (`person_native_key_fixed`) in the writer, in `quarantineKey` and as a schema trigger | the resolver derives native groups first; native-closed `splitPerson` (`person_split_native_key`); `owner_different_native_key` |
| Claims | One native-first function (`holderSql`, written by `claimStatements`/`claimsOfKeys`): a native key maps to the Person holding its native records, a bridge-only key to its one compatible holder, a rejected row takes no part; written as a shadow from the first batch (no claims-off refusal, no whole-key clause in `person_key_claim_evidence`); second-owner refusal only at `mode = canonical` | bridge-only mapping from the resolved **union** of native groups, instead of the single-Person holder test |
| Bridge evidence and rejection | Raw assertions are kept; the `conflicting` column means one rejected assertion; a native row cannot be rejected | the resolver accepts a compatible union, a contradictory one stays a computed candidate; `quarantineKey` becomes the one-row rejection; `readKeyConflict`, `keyFence`, `correctKeyConflict`, `owner_key_conflict` and the whole-key quarantine are removed |

Until S2b lands, the pure resolver above still quarantines a key as a whole and `quarantineKey` and `correctKeyConflict` still carry the generation machinery for a **bridge** key; those are the code S2b removes. They cannot touch a native row. The O1 operator ([PR 1247](https://github.com/vladimino/iptv-watchlist/pull/1247)) pins the earlier file and is re-pinned to the revised one when it is delivered.

### Limits and what is not here

Not here: the producers that call the resolver at admission (card S4), Person-level fact tables, state and signals (S5), the read model (S7), the offline reconciliation proof (S3) and every production operation (O1 to O5). A merge or split over the caps is refused (`film_person_bounded`), never truncated. There is **no chain planner**: a trusted key held by more Persons than one batch carries cannot be merged in provable steps, because every step must see the whole holder set (the outside holders of the first subset are joined to it), and lossy evidence compaction is not an option. Larger merges, a Person above `MERGE_RECORD_CAP` records and key rows above `KEY_ROWS_CAP` are the explicit **prerequisite of card S3** (offline reconciliation), with this executable acceptance: a persisted fixture of at least 20 Persons holding one trusted key (90 records) must reconcile to one Person through a design that keeps every step re-provable against the full holder set, or be refused whole with a named code; until then the writers refuse it. Large reconciliations are not a product ceiling, only not delivered here.
