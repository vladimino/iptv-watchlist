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
   - The owner cannot split one source key. Such a `different` is reported as the informational issue `owner_different_native_key`, and the key stays one human.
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

- A record is its own node. Its **native key** is a function of its id ([ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md)): `person:tmdb_actor/<id>` and `person:tmdb_director/<id>` give `tmdb_person=<id>`, `person:actor/<slug>` and `person:director/<slug>` give `letterboxd_person=<slug>`, `person:role/<text>` gives none. A row is **native** exactly when its `(scheme, value)` is that function of its own `record_id`; the caller's flags and the `obtained` column never decide it. A native row is fixed: always trusted, never `conflicting`. The native key of every STORED record is unconditional evidence, in the pure resolver and in the writers alike: an explicit row only repeats it, and the absence of one never erases it. A native link is always `same_key`, whatever the `obtained` of its rows.
- **Direct identities first.** The records of one native key (an actor and a director record of one TMDB id) are one human before any cross-source evidence is read (`same_key` link), with no conflict state. Two distinct native values of one scheme are never joined by weaker evidence.
- **Bridge evidence proposes unions.** A non-native row (`external_bridge`, TMDB `external_ids`, `co_credit`, an owner `same`) proposes that two records or their native groups are one human. Keys are applied in a fixed order (scheme order above, then value), so the grouping is a function of the evidence and never of input order:
  - `same_key`: the linking rows were obtained from the source's own record (`credit`, `legacy`, `owner`);
  - `external_bridge`: at least one linking row was obtained through `external_ids` or a verified `bridge`;
  - then the existing `owner` and `co_credit` steps, unchanged.
- A union is **accepted** when it is corroborated under the existing trust rules (the row is `trusted`), compatible with the native ids (the union would not put two different values of one scheme into one human, for every scheme) and compatible with the applicable owner decisions. Different current Person memberships are not contradictory evidence.
- **Native first.** A key some record's own id carries resolves to the human holding those records; each bridge row naming it is judged on its own against that anchor, so an incompatible row (native `191` asserting `190`) never vetoes the native mapping, the lookup of `190`, or a compatible row of another record. A bridge-only key (`imdb_nm`, `wikidata`, a key no native record carries) joins its groups all or none.
- **One adjudication over the whole candidate set.** After the native groups are fixed, every trusted bridge assertion proposes a union (an edge). The edges are judged together, never one after another: an edge is refused when it is incompatible alone (including a key of a native scheme that contradicts the native values even where no record holds that native key, and an applicable owner `different` between its groups), when it competes with another edge that shares one of its groups (two plausible targets, within one key or across keys, such as one Letterboxd record asserting both `190` and `191`), or when the component formed with the surviving edges is incompatible. Neither a key order, a record order nor an input order ever decides a human. A refused edge is a computed candidate; rejecting or disambiguating one row lets the remaining valid link join, and an independent compatible edge always joins. The writers' bounded proof reads the same competing holders (every key of the decided records, native ones included) and refuses an incomplete set.
- **Computed candidates, nothing stored.** A union that is not made is reported as a `conflicting_keys` candidate (it would join two different values of one scheme) or an `owner_different` candidate (an applicable owner `different` forbids it), with the `keys` involved. There is no `quarantine` flag, no `quarantinedKeys` on a human and no whole-key state.
- **Per-row rejection.** A specific wrong assertion is rejected by marking that one row `conflicting` (`rejectKeyRow`): a rejected or untrusted row links nothing and never touches another row or a native claim. Rejecting the row only stops the candidate report.
- An owner `different` between two records that share a native key is not an identity decision: the informational issue `owner_different_native_key` (names the key, in both modes) changes nothing. An owner `different` between records joined only by bridge evidence forbids that union.
- A name, a transliteration, a portrait or a model output is never evidence. Ambiguity stays a candidate. Evidence for an unknown record, an unknown scheme or an empty value is the issue `invalid_external_id` and is never guessed.
- Additive output: `links` totals gain `external_bridge`, a link carries `key` and `obtained`, and a human carries typed `externalIds` in this mode.

### Pure planners

`src/domain/canonical-person-membership.js`, no I/O: `chooseSurvivor` (a trusted TMDB key, then a Letterboxd key, then the smallest id), `planMerge` (bounded to `MERGE_PERSON_CAP` = 8 Persons and `MERGE_RECORD_CAP` = 96 records, fails closed; the caps are derived from the D1 limits of 60 statements and 100 bound parameters per batch); there is deliberately no chain planner (see the S3 boundary below), `planSplit` (at most `SPLIT_GROUP_CAP` = 6 new Persons; the separated records are regrouped by the resolver, so records that are still one human stay together; the separated set must be closed under native keys: a native actor/director pair never leaves apart, `person_split_native_key`; a bridge key shared with a staying record does not refuse the split), `mintSplitPersonId` (a fresh id derived from the split's identity and records, never a retired id) and `planFactScopes`.

`planFactScopes` implements "Person-level facts keep their scope": a fact (`owner_name`, `owner_preferred`, `ai_localization`, `person_decision`) whose record scope falls wholly inside one resulting Person goes with that Person; a fact spanning several is transferred to **none**, stays as history, re-arms every Person it touches and, for owner kinds, yields an `owner_scope_review` item; a fact wholly outside the change is untouched. S2 stores no Person-level fact (their tables belong to card S5): `splitPerson` returns this plan as `scopes`.

### Writer and receipt contract

Three dormant commands, each ONE D1 batch (the [AIR-367 pattern](film-person.md)), each carrying the commit-time proofs of the S1 repositories: the Film/Person marker is `d1`/`open` at the generation read, the `revision` of **every** Person it touches, the person authority `generation` and `mode`, the Persons exist and are not redirects, the caller's `guards` (applied by **all three** commands, on first application and on replay; what a guard proves, for example the authenticity of an owner-attributed rejection, is the caller's responsibility and no new authority is created here). A batch that proves false rolls back whole (`film_person_revision_conflict` for a lost revision race, `film_person_precondition` for any other false proof). Every touched Person's revision is bumped. A `receiptMark` adds the same atomic receipt tail as `writeRecordEvidence`; its target is the survivor of a merge, the Person that was split, or the Person that holds the rejected row.

**One identity decision, from stored evidence.** `mergePersons` does not take its basis or evidence on trust. It reads the stored rows of the listed Persons (every explicit key row with trust, conflict and origin, names, and for `co_credit` the credits and the verified state of each Film) and runs the single resolver in evidence mode over exactly that. The native key of each stored record counts as evidence even where no explicit row was written; the neighbourhood therefore includes the outside holders of the decided records' native keys (found by record id) and the batch re-proves that exact holder set.

The proof is not local: a native key resolves to the human holding its native records (an outside bridge row cannot veto it, and competing plausible targets, for example two native Letterboxd slugs asserting one TMDB id, are never chosen between: the association stays a computed `conflicting_keys` candidate and a unique compatible group still joins), a trusted key held by a record outside the set that the resolver would join is a join the decision must not ignore, and a co-credit is unique only if the decided record has **exactly one partner across all of its verified Film/role slots**. The **neighbourhood is derived from the candidate evidence, never from the links already accepted**: every `(scheme, value)` of every key row of the decided records and, for a `co_credit` merge and for every split, **every** `(film_id, role)` slot the decided records are credited in, including slots only one decided record holds (an outside partner there makes the link ambiguous). The other holders are read by indexed lookups driven from one JSON list (`json_each` joined on `(scheme, value)` and `(film_id, role)`; never the catalog) and fed to the same resolver together with their own other rows. A neighbourhood beyond the caps (`NEIGHBOR_RECORDS_CAP` 24, `NEIGHBOR_PERSONS_CAP` 12, `KEY_ROWS_CAP`, `PAIR_ROWS_CAP` 400 slots) is refused with `film_person_bounded`: an incomplete proof is no proof. A `co_credit` decision inside a densely credited cast is therefore an **explicit prerequisite of card S3** (offline reconciliation), not a partial answer here. A neighbour the resolver would **join** to a decided record is never absorbed: a merge is `person_merge_unproven` (the set is incomplete), a split `person_split_unproven`.

**Read order and fence.** Holders are discovered first, then the **revision** of every holding Person is read, then their evidence, so the evidence read is never newer than the fence it is judged by: a legal S1 write after the revision read bumps that revision above the fenced value and fails the batch (tested with an actual S1 write injected at each read). What was not read is fenced in the batch: the **exact set of holder tuples** `(scheme, value, record_id, person_id)` and `(film_id, role, record_id, person_id)` (the count AND every read tuple, so a holder that was replaced or moved to another Person by a legal merge or split fails the batch even with unchanged cardinality) and the revision of every outside Person that holds one. The listed Persons are fenced by revision and by their key rows asserted exactly (trust, conflict, origin); alias and credit **counts** are only a cheap secondary check, the revision is the fence. The verified/unverified state of **every candidate Film** (all Films of the decided records' credits, not only those of accepted links) is asserted in one statement. Evidence that changes between read and commit fails the batch (`film_person_precondition`).

**Ledger evidence digest (ADR 0236 decision 1).** `person_merge.evidence_digest` is the digest of the actual decision evidence: the basis, the listed Persons, the links the resolver found, every key row and outside row and credit it was judged against, the verified Films and the fenced revisions; for a split also the resulting grouping. Two different factual grounds for the same membership change therefore have different digests. The identity of a **command** (for a replay) is its stable id, kind, basis, the listed Persons and the durable `person_merge_member` rows (for a split the Person, the separated records and `reverts`); it is checked from those, not re-derived from the digest. The 0058 column and constraint are unchanged.

**Owner decisions before S5.** `owner` is not a basis a writer can prove: an owner decision is authenticated by the owner-review authority and stored in the Person-level fact tables of card S5. Until that exists a writer refuses any `decisions` input with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed; `MERGE_BASES` are `same_key`, `external_bridge` and `co_credit`. The pure resolver still models owner `same` and `different` decisions, and the derived read projection keeps honoring the existing [AIR-126](person-name-review.md) role links exactly as before. What is gated: an owner `same` decision with no shared key or verified co-credit cannot be written as a merge, and an owner `different` decision is honored only through the guarded `rejectKeyRow` / `splitPerson` commands (a rejected bridge row, a detach). S3 (offline reconciliation) and S4 (identity-first writers) must therefore **report every owner `same` decision they cannot honor as pending** and must not declare completion or silently admit past it; the owner decision writer itself is the acceptance of S5 (recorded on the cards, not only here). `splitPerson` regroups the separated records by the same resolver over their **complete** current evidence (keys, where a rejected bridge row links nothing; credits on verified Films) and fails closed with `person_split_unproven` when an outside record would join a separated one. The separated set must be closed under native keys (`person_split_native_key`).

`owner` is not a basis a writer can prove: an owner decision is authenticated by the owner-review authority and stored in the Person-level fact tables of card S5. Until that exists a writer refuses any `decisions` input with `person_owner_authority_unavailable` (fail closed), whatever basis is claimed; `MERGE_BASES` are `same_key`, `external_bridge` and `co_credit`. The pure resolver still models owner decisions. `splitPerson` regroups the separated records by the same resolver over their **complete** current evidence (keys, where a rejected bridge row links nothing; credits on verified Films; the other holders of the keys and credits the links stand on) and fails closed with `person_split_unproven` when an outside record would join a separated one or the grouping changes once the other holders are read.

**Replay contract.** A decision is identified by its stable id. A consumed decision is never applied again, whatever the membership is by then. The replay is itself a fenced batch: it carries the marker proof, the authority assertion and the caller's `guards`, and asserts the consumed decision's exact stored content (ledger row, every member row, or the byte-identical event); it writes nothing and bumps no revision. The stable identity of a merge or split includes the command: `evidence_digest` is the digest of the command (kind, basis, listed Persons; for a split the Person, the separated records and `reverts`), so the same id with another command is `person_merge_id_reused` even where the membership matches. Because it bumps no revision the S1 receipt tail cannot settle on it, so a replay that carries a `receiptMark` is refused with `person_decision_consumed`: the caller abandons that receipt as already consumed instead of leaving it pending behind a false success. Stored events are written in canonical text (`stableJson`, also used by the S1 writer), so SQL equality of an event is semantic equality. Receipt reconciliation is the caller's: a receipt refused as consumed is abandoned by the caller, the writer never settles it.

| Command | Does | Replay |
| --- | --- | --- |
| `mergePersons` | Membership change of 2 to 8 Persons (more is refused, see the S3 boundary) into the deterministic survivor: `person_merge` row (parent = newest ledger row of the set, fenced in the batch), `person_merge_member` per moving record, the denormalized `person_id` of every evidence row follows its record, claims of the keys of the set are deleted and recomputed from the evidence, retired ids get `person_redirect` (earlier redirects are repointed, so a chain stays one hop). Refused unless the stored evidence proves one human by the claimed basis (`person_merge_unproven`: two different native values of one scheme, an outside record the evidence would join, an unverified Film or a bare name prove nothing). A disagreement between bridge values of records of one native key is provenance, not a second identity. | Keyed by `mergeId` (the stable identity of the decision). Same content: proven no-op (see the replay contract), so a merge undone by a split is never re-applied. Other content: `person_merge_id_reused`. A receipt on a replay: `person_decision_consumed`. |
| `splitPerson` | Separated records leave a Person; each regrouped group becomes a NEW Person (`person:h/...`, `role_id` = id) with its records, aliases, ids, credits, ordinals and portrait evidence, **including rows imported after the merge** (they were written against the record id). The original Person keeps its id and its redirects. `reverts` writes `reverted_by` once on the merge it undoes. Refused when the separated set is not closed under native keys (`person_split_native_key`). A bridge key shared with a staying record is allowed: it then maps to no Person (computed ambiguity) until its wrong row is rejected. | Keyed by `splitId`; same rule as merge. |
| `rejectKeyRow` | Rejects ONE bridge assertion: that row is marked `conflicting` and untrusted (the existing column) and one conflict event (the S1 event shape, so a redelivery of the same source observation counts once) is appended to its history; the raw first observation stays. Fences the Person holding the row; the claim of the key is re-derived native first in the same batch, so no native claim and no other row is touched. A native row is refused (`person_native_key_fixed`). | A row whose history already holds the event: no-op. |

Claims are a derived shadow, native first ([ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md), card S1b): every claim-writing batch recomputes them from the evidence with the one holder function `holderSql` (`claimStatements`/`claimsOfKeys` in `src/canonical-person-store.js`): the native holder is derived from the `person_record` ids themselves, so a record admitted with no explicit evidence row (alias or credit only) already holds its native key; the stored claim carries its holder's own revision; inside one multi-record batch every record is admitted first and the native keys of the admitted records are given to their native holder before any evidence row is written, so the result does not depend on the order of the records, and asserts the person authority generation and `mode` it read. No command writes the legacy `person_external_id`, `person_alias` or `film_person_credit`, changes an authority marker, calls a model, TMDB or an external service, or runs from a route, job or Task.

### Row rejection and wrong-link correction

One contract for S3, S4, S5 and S7 ([ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md), delivered by S1b [AIR-777](https://trello.com/c/Cq77w5Bf) and S2b [AIR-778](https://trello.com/c/BnDtKCq3)); there is one resolver (`canonicalPersons`), one authority for the mapping `(scheme, value) → Person` (`person_key_claim`, derived) and no second evidence lifecycle. Everything is dormant and unapplied; no production operation.

- **Native identity** is a function of the record id (`nativeKeyOf` in `src/canonical-person-store.js` and `nativeKey` in the domain resolver, `nativeSql` in SQL, proven equal). A native row is always trusted and never conflicting: refused by the writer and by the schema (`person_native_key_fixed`).
- **Claims** are a derived shadow written from the first writer batch (`holderSql`, `claimStatements`, `claimsOfKeys`): a native key maps to the Person holding its native records, whatever other rows name it; a bridge-only key maps to the one Person holding its trusted, non-rejected rows (two holders: no claim, a computed ambiguity); the mode flip of O3 creates no claims.
- **Rejecting a wrong assertion** is `rejectKeyRow`: per row, with one provenance event, no whole-key state. A re-observation of the source never re-trusts it (`writeRecordEvidence` keeps a `conflicting` row untrusted and has no correction input). Undoing a mistaken rejection is the owner path of card S5 and is recorded as a provenance event.
- **Correcting a wrong link** is a detach: `splitPerson` over a set closed under native keys, with `reverts` naming the merge it undoes. The ledger (`person_merge`, `person_merge_member`) and every credit, alias, evidence row, redirect and Person-level fact scope are kept; `planFactScopes` still decides the scope of facts.
- **Owner `different`.** Between records sharing a native key: the informational issue `owner_different_native_key`, nothing changes. Between records joined only by bridge evidence: the union is forbidden (an `owner_different` candidate) or rejected/detached. S3 and O2 honour the `different` decisions that actually exist as constraints on bridge unions and never report an unexecuted legitimate `different` as applied; an owner `same` stays pending until S5.

**Removed by S2b** (nothing replaces them): `readKeyConflict`, `keyFence`, `correctKeyConflict`, `quarantineKey` (it became `rejectKeyRow`), the conflict generation and the correction events, the `person_correction_*` codes, the whole-key quarantine and `quarantinedKeys` of the resolver, `owner_key_conflict` and `owner_split_same_key` (the one informational `owner_different_native_key` remains), `person_split_shared_key` (now `person_split_native_key`), the in-batch rule that two Persons may not share a trusted key after a split, and the synthetic native-conflict fixtures. The ledger replay and receipt contract above is unchanged.

Scenarios of the ADR, each covered by `tests/canonical-person-membership.mjs` and `tests/canonical-person.mjs`: same native actor/director; a compatible TMDB/Letterboxd bridge; an erroneous bridge `190` on a record whose native id is `191` (the `190` lookup is not blocked, the report is a computed candidate); an ambiguous association; rejection of a specific row and a re-observation; a native-closed detach that keeps origins and ledger; replay and fence guards of genuine mutations.

### S1b / S2b scope split (ADR 0242)

| Area | S1b ([AIR-777](https://trello.com/c/Cq77w5Bf), delivered with the revised unapplied `0058`) | S2b ([AIR-778](https://trello.com/c/BnDtKCq3), this delivery) |
| --- | --- | --- |
| Authority | The independent `claims` column and its CHECK are gone; the one switch is `mode` | none |
| Native identity | `nativeKeyOf`, `isNativeRow`, `nativeSql`; native row fixed in the writer and as a schema trigger | the resolver derives native groups first; native-closed `splitPerson` (`person_split_native_key`); `owner_different_native_key`; the writer-side native backstop of a merge |
| Claims | One native-first function, written as a shadow from the first batch; second-owner refusal only at `mode = canonical` | none (the same function; `rejectKeyRow` and the split re-derive it) |
| Bridge evidence and rejection | Raw assertions are kept; `conflicting` means one rejected assertion | the resolver accepts a compatible union and computes a contradictory one; `rejectKeyRow`; the whole-key quarantine and the correction protocol are removed |

The O1 operator ([PR 1247](https://github.com/vladimino/iptv-watchlist/pull/1247)) pins the revised `0058`; S2b changes no schema, so no pin moves.

### Limits and what is not here

Not here: Person-level fact tables, state and signals (S5), the read model (S7), the offline reconciliation proof (S3) and every production operation (O1 to O5). A merge or split over the caps is refused (`film_person_bounded`), never truncated. There is **no chain planner**: a trusted key held by more Persons than one batch carries cannot be merged in provable steps, because every step must see the whole holder set (the outside holders of the first subset are joined to it), and lossy evidence compaction is not an option. Larger merges, a Person above `MERGE_RECORD_CAP` records and key rows above `KEY_ROWS_CAP` are the explicit **prerequisite of card S3** (offline reconciliation), with this acceptance (ADR 0242, which dropped the synthetic 20-Person fixture): realistic persisted shapes (actor/director pairs, namesakes, multi-source credits, dense co-credit, a wrong cross-source link and its detach) reconcile through bounded, resumable units that keep every step re-provable against the full holder set; a technical cap means "resume with smaller units", never an unresolved identity and never an exclusion. Until then the writers refuse an over-cap decision. Large reconciliations are not a product ceiling, only not delivered here.

## Identity-first writers and the causal shadow (S4, AIR-755)

Delivered **dormant and offline**. There is no new producer, no new route and no flag. The three standing fenced writers of `src/canonical-mutations.js` (`mutatePerson`, `mutateFilm` for credits, `mergeFilms`) append the shadow statements of `src/canonical-person-shadow.js` to **their own batch**, so the legacy rows and the shadow rows commit or roll back together.

**Writer inventory.** `tests/canonical-person-writer-inventory.mjs` classifies every SQL writer of `person`, `person_external_id`, `person_alias` and `film_person_credit` in `src`: shadowed by the three writers above; open-only projectors that go through those writers; S2 membership writers; S5 localization writers. Operator scripts are listed separately. A new writer outside those classes fails the test.

**Resolver and fence.** `src/canonical-person-key.js` is the leaf both the S1 store and the Worker hook import (no cycle in the scoped bundle). Before O3 the legacy tables stay authority; the shadow holds records, trusted key evidence, aliases, credits and native-first claims, all derived from the legacy write. The holder is derived inside the batch from `person_record`, never read first, so a record whose native sibling already has a holder joins it: **a proven key never creates a second Person**. A native row is forced trusted and non-conflicting; a caller flag cannot reject it. Untyped keys are skipped, never coerced. `removeExternalIds` is not mirrored (shadow evidence is append-only provenance).

**Causal shadow.** The writer reads the person schema verdict once, after the gate: `absent` (migration 0058 not applied: the legacy write is unchanged and the batch carries an absent proof that rolls back if the schema appears before commit), `ready` (the batch proves the authority generation and mode it read), anything else fails closed (`canonical_person_schema`, retryable). A mode flip or generation move between the read and the commit rolls the whole batch back. Credit writes revise the credited holders' `canonical_revision`, so a merge or split that read them earlier fails closed; this is why a Person's revision can move on a credit-only write.

**Statement allowance.** The shadow adds at most `SHADOW_STATEMENT_ALLOWANCE` (80) statements to the writer's `MUTATION_STATEMENT_CAP` (60). The number is derived, not chosen: the legacy writer accepts at most 60 statements, so at most 58 evidence rows (one statement each), 58 aliases (bulk, 10 per statement, 6 statements) and a fixed part of at most 14. Input the legacy writer accepts is therefore never refused by the shadow; credit writes cap at `SHADOW_CREDIT_PERSONS_MAX` (80) persons. Errors: `person_key_claim_conflict` (a second owner of a claimed key, permanent) and `canonical_person_schema` (retryable).

**Bridge unions** are decided by `mergePersons` (S2), not by S4 admission. S4 stores bridge evidence as asserted; ADR 0242 decisions still hold: an owner `different` on a native key is a no-op, a legitimate cross-source `different` stays a constraint, a wrong-link correction is native-closed, native-first claims shadow from the first writer batch; there is no whole-key quarantine, no correction generation and no independent claims switch.

**Activation boundary and O3 rollback.** Nothing here switches authority. After O3 a compatibility projection follows the same writer contract. To roll back O3, return the authority marker through its own fenced, owner-approved procedure (see the O-series runbooks); a code rollback does not revert shadow rows, markers or revisions. This card performs no production write, migration, backfill or flag change.

**Credits (source-aware).** A legacy credit carries no source, character or source value, so its mirror row records exactly what is known: source `legacy`, the legacy display ordinal as that origin's ordinal, character and source value NULL (unknown). A legacy removal retracts only the legacy-origin row of that record and role, and runs before the mirror, so a remove and an upsert of the same pair in one call leaves the credit mirrored. A named-source contribution is never deleted by a legacy removal and is never overwritten by the mirror. A Film merge moves every named-source contribution of the retired Film with its source, source ordinal, character and source value unchanged (an identical one is not duplicated); the legacy-origin rows are display order, re-derived from the merged legacy credits.

**The receipted `person_state` path** (`recordPersonState`) appends the state shadow in the same batch: it admits the record where needed, mirrors every legacy alias of the Person (the held-value alias) into the record's shadow aliases and revises the current holder, which is not the legacy Person id once the record joined another Person or was merged away.

**Open at this revision (AIR-755 review):** admission through the shared resolver and the surviving producer uniqueness veto (P1 #1), and the causal-delta contract with the S3 manifest including retraction and tombstones (P1 #4), are being coordinated with AIR-754 and are not delivered here. The budget evidence of P1 #5 is interim: see the note in `tests/canonical-producer-budget.mjs`.
