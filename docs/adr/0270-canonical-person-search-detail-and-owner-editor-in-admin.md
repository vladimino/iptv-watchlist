# ADR 0270: One canonical Person search and read contract over every admitted Person, with a Person-owned derived term index, Admin routes over the shared reader, and the owner editor on the canonical Person (merge and undo included)

**Status:** Accepted  
**Original decision date:** 2026-12-21 (Product Owner). Selected option: **Concept A (Person-owned derived search index) plus the owner editor including merge and undo of a merge with restoration of the prior Person id**, accepted at design HEAD `0a2614685290c055bdf10260318017eb9ebc7302`, including the narrow amendment of ADR 0236 decision 1  
**Recorded at:** 2026-12-21, from `main` `4febb5ed`; code claims re-verified against `main` `5a5a033f`  
**Approval source:** [Product Owner decision recorded by the Controller, 2026-12-21](https://github.com/vladimino/iptv-watchlist/pull/1842#issuecomment-7926648754)  
**Related work:** [AIR-982](https://trello.com/c/vgbkePXK); builds on [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) (Accepted) and [ADR 0242](0242-native-person-key-is-role-neutral-identity.md) (Accepted); mirrors [ADR 0243](0243-canonical-film-search-and-read-contract.md) (Accepted); inputs: the dormant owner command contract of AIR-765 and the S7 reader of AIR-758. Out of scope: AIR-868 (cross-domain Admin ADR), AIR-980, AIR-981, any public Person page.  
**Supersedes:** None. It amends ADR 0236 decision 1 narrowly (decision 7) and no other Accepted record.  
**Superseded by:** None
**Amends:** [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) decision 1, narrowly (decision 7): a merged-away Person id may return only through the exact undo of that merge
**Extended by ADR 0271:** [ADR 0271](0271-person-catalog-public-read-contract-and-person-pages.md) (Accepted 2026-12-22) adds the public Person catalog and page that this record keeps out of its scope

## Context

### What exists at `4febb5ed` (read, not run)

- **Admin Person search, detail and queues are programme-snapshot only.** `src/admin/read.js` `adminProjection` builds `people` only from the persons embedded in the pinned programme, keyed by `roleId`. A retained Person with no EPG programme, or a role-neutral canonical id (`person:<opaque>`), is unreachable; a roleId finds one *record*, not the human.
- **The Film side already moved.** `GET /api/admin/film-search` and `/api/admin/film-id/<segment>` read the shared Film reader over the derived term index of ADR 0243. ADR 0243 explicitly left "people search scope" open "until Person search has its own decision". **Person has no equivalent.**
- **The S7 reader exists and has no text search.** `src/canonical-person-reader.js` serves `readCanonicalPerson`, `readPersonAliases`, `readPersonFilmography` (recursive MIN-seek, one seek per distinct Film, cursor bound to the membership digest) and `resolvePersonByKey` (exact key only). Its only caller outside itself is the catalog identity route. There is **no name-to-Person lookup anywhere**: `person_record_alias.value` and `person_dimension.value` are unindexed (migration 0058 indexes `(person_id, kind)` only) and SQLite `lower()` cannot fold `ё` or Cyrillic, so it cannot be an index expression (the ADR 0243 necessity proof applies unchanged).
- **The owner name review is snapshot-bound.** `POST /api/admin/people/<id>/name-review` resolves `snapshot.records.personSubjects[personId]` and answers `missing_person` for any Person outside the programme; its legacy write is the `owner_review_entry` overlay keyed by roleId.
- **The canonical owner command contract exists, is narrow and is dormant-gated.** `command.ownerDecision` goes through `registerOwnerDecision` and `applyRegisteredDecision` (`src/canonical-person-owner-editor.js`) into `applyOwnerCommand` (`src/canonical-person-owner-commands.js`, receipted through `receiptedWrite`, request id from decision id, target and digest, captured revision never refreshed). It accepts `reject`, `reverse` and `detach` only (`canonical-person-owner.js`) and answers `scope_off` unless the Person Enrichment scope is on. The live scope, route and authority-mode state were **not** read for this record and are not assumed.
- **Merge and its undo have no authenticated command.** `mergePersons` (basis `owner`) and `splitPerson` with `reverts` exist in `src/canonical-person-membership.js` and are called only by the offline O2 script and tests. `decisionOf` has no `merge` action and no `reverts` field.

### Problem

The owner cannot find an arbitrary admitted canonical Person, cannot see a complete canonical detail and back-filmography, and cannot run the existing owner operations on a Person that is not in the current programme. The cause is the same as for Film: Person collections in Admin are by-products of a programme document, and the canonical Person tables have no addressable text index. Another projection over the programme would repeat the cause. The premise kept is ADR 0237 and ADR 0236: D1 canonical Person is the single source, reads are indexed and bounded, an ordinary read writes nothing.

### Concept Review outcome

| Candidate | Disposition |
| --- | --- |
| **A. Person-owned derived term index + shared reader + Admin consumers + minimal extension of the owner command contract** | **Selected by the Product Owner (2026-12-21).** |
| B. Index-less bounded lookups (ids, exact key, id prefix) | Rejected: cannot find a Person by a name or an alias across the catalog, which is the acceptance. |
| C. Generalize the Film index tables into one shared subject-kind table | Rejected: edits a delivered, live Film path, couples two lifecycles and two backfills, needs an ADR 0243 amendment. The pure fold and builder code is reused, the tables are not. |
| D. Materialized name column on the alias or dimension tables | Rejected: a substring match stays unindexed; same schema change as A with worse semantics. |

Owner decisions recorded for this record: **merge ("identity same") from Admin is in scope** with a no-write preview and an explicit confirmation; **undo of a merge is a split with `reverts`, an exact ledger reversal that restores the original prior Person id**. Inherited, not new owner choices: the Film matching semantics (normalized substring, prefix below three characters, all tokens within one name, relevance by default with an alphabetical option), and the ADR 0242 vocabulary (there is **no stored `different` verdict**; "different" is a row rejection or a native-closed detach, and the UI shows the consequence per underlying operation, with no standalone "different" button). Production activation is **not** part of this record (decision 9).

## Decision

This record defines the contract and its delivery graph. Nothing is delivered, deployed, activated or applied by it. **No migration number is reserved here** (agent-workflow, global D1 schema delivery: the owner assigns the next number at delivery time; the number is re-verified against `main` at each schema PR).

### 1. The searchable collection

Every canonical `person` that holds at least one `person_record` and is **not a redirect source**, one result per canonical `person.id`:

| Case | Contract |
| --- | --- |
| Person with no EPG programme, no credit in the current programme, role-neutral id | A result. Programme membership is an optional display fact, never the boundary |
| Redirect source (merged-away Person) | Never its own result. An id query resolves it through `person_redirect` (bounded, cycle typed) to the survivor. Old names reach the survivor because the survivor's membership now includes the source's records, so its names are derived from them |
| Key query that two Persons hold (computed ambiguity) | A typed `ambiguous` item with no guess |
| Id or key that no record carries | Typed `unknown` |
| Person whose records were all detached away | Not a result (the detached records form their own Persons) |

### 2. One normalization, one name set

- **The fold is the Film fold.** `normalizeFilmSearchText` (`src/domain/film-search.js`) is reused as is; ADR 0243 decision 2 keeps owning it. No fourth variant.
- **The Person name set is a pure function of authority**, computed with the S7 policy and never read back from a projection: the **preferred name** (`preferredName` over the name facts of ALL member records: owner, external, AI, historical tiers), every accepted name fact (`nameFacts`), the original-alphabet name, and every stored `person_record_alias` of kind `name`. An unverified value is searchable evidence, never a display name (the `projectAliases` rule).
- **Display name** in a result is the S7 `preferredName` (`value`, `status`, `tier`); a `missing` status displays the original-alphabet name with an explicit label. A same-tier name conflict stays typed (`conflicts`, signal `owner_name_conflict` or `name_conflict`) and is shown as a conflict; nothing is elected.

### 3. The derived term index (justified bounded projection)

**Necessity.** Identical to ADR 0243 decision 3: a normalized key cannot be derived in SQL, computing it on read means scanning every name, INV-14 forbids that.

**Shape (conceptual; physical names and the migration number are not fixed here).** One derived term table keyed by `(kind, term, person_id, name_id)` clustered by that key with a `src_mask` (preferred name, accepted name fact, original, stored alias), a covering index by `(person_id, kind, name_id)`, plus one **sort row** per Person `(sort_key, person_id)`; `name_id` is the ordinal of a distinct normalized name inside its Person. `name` rows (the verified text), `gram` rows (trigram candidates, always verified against the full name), `token` rows (word prefixes for queries whose tokens are all shorter than three characters), and one sort row (normalized preferred name; a Person with no name sorts last under a fixed rule; ties by `person_id`). All rows of one Person, **including its sort row**, are replaced as a unit by the same writer, fence and parity contract. The table stores `person_id` only as a pointer; it holds no identity claim and decides no identity. It is derived, droppable and rebuildable from `person_record`, `person_dimension`, `person_localization_source` and `person_record_alias`; no second authority and no R2 copy.

**Term rows per Person are bounded by the builder, not by hope.** The stored name sources are **not** capped by their writers (ADR 0249: aliases and variants travel as bound JSON lists "with no item-count ceiling of our own"), and the S7 reader caps (`PERSON_ALIAS_CAP` 400, `PERSON_RECORD_CAP` 200) are **read-list caps, not storage caps**. The index therefore must not inherit "bounded" from them. The contract:

| Bound | Value (provisional; S1 re-measures with real names and may change it without a contract change) | Rule |
| --- | --- | --- |
| Distinct normalized names indexed per Person | at most 64, taken in a fixed priority order: preferred name, original, accepted name facts by tier, stored aliases by `(record_id, kind, value, source)` | Excess names are **not indexed**; the Person is marked `indexed_partial` in its sort row |
| Length of one indexed name | at most 120 normalized characters (longer: truncated for term generation, verified against the stored full text) | A name that long is evidence, not a handle |
| Rows per name | one `name` row, at most 118 `gram` rows, at most 20 `token` rows (the builder keeps the first 20 distinct words) | follows from the length bound and the word cap |
| **Rows per Person** | **at most 64 × (1 + 118 + 20) + 1 = 8 897, independent of the alias, record and credit counts** | the unit replace writes at most this many rows and one delete |

The typical Person has a handful of names (tens of rows). A `indexed_partial` Person is still findable by its first 64 names and is reported by the parity report and typed in the result envelope (`indexed: partial`), never silently treated as complete. The **maximum unit replace** (8 897 inserts plus the delete) is the single D1 batch-size risk of the design and is a named S1/S2 proof obligation against the actual D1 statement and byte limits; if it does not fit one fenced batch with the writer's own statements, the bound is lowered by S1 evidence (a smaller cap), not split across batches (a split unit is an index inconsistency window).

**Index writer maintenance cost (documented, as for Film).** Every Person writer that changes the name set or the membership rewrites that Person's unit in its own fenced batch: cost per write = one delete plus the rows of the unit (typically tens, at most 8 897), counted in `rows_written`, a recorded measurement and not a go/no-go threshold under the Workers Paid baseline. A **merge or split rewrites up to two units** (survivor and source, or the new Person) in the merge batch; the merge writers already run as a single fenced batch and recompute revision, marker and claims, so the term step is additional statements in the same batch. The cost is paid by writers that are rare for Person (enrichment name and alias writes, owner decisions, merge, split, the shadow projection), not by reads. The number of Persons and the name skew are not known at this record and are to be **measured in S1**, not assumed.

**One consistency contract.** The unit of a Person is a pure function of its name set and membership. **Every path that changes any input rewrites the unit in the same fenced batch**; nothing in ordinary runtime depends on a reconciliation pass for freshness:

| Input change | Who rewrites the unit |
| --- | --- |
| New Person or record admitted; `person_record_alias` written | the Person shadow and admission writers (`canonical-person-shadow.js`, `canonical-person-mutation-producer.js`, `canonical-person-adapters.js`) through the one exported term builder |
| Name state (`person_dimension` localization) written | `canonical-person-state.js` `recordPersonState` (the fenced state writer) |
| Person Enrichment name and alias effect | `person-enrichment-writer.js`, in its existing fenced batch |
| Owner name decision (decision 6) | the owner-authority state writer, same batch |
| Merge, split, detach, undo | `canonical-person-membership.js` (`mergePersons`, `splitPerson`), the unit of **both** Persons |
| Owner key reject or reverse (changes membership through the holder function only when it moves records) | the same membership writer when a record moves; a pure row rejection changes no name set and rewrites nothing |

A **writer-inventory test** (like `tests/film-search-writer-inventory.mjs`) enumerates every function that writes `person_dimension`, `person_localization_source`, `person_record_alias`, `person_record`, `person_redirect` or `person_merge` and fails when one is not in the inventory with a unit-rewrite step, so a future writer cannot silently skip the index.

**The reconciler serves backfill and repair as a fenced outcome and adds no queue.** A bounded, resumable, dry-run-first planner compares the expected unit of each examined Person with the stored unit **independently of any other projection**, so a Person with correct state but missing or stale terms is planned and repaired (own intent, receipt, readback and recovery with a pre-image of the unit). It also produces a **parity report** over all Persons; a report with a skipped range fails the activation gate. The planner is delivered as code; **executing it is a production write that needs its own operation-specific owner GO** (decision 9).

**Stale-hit handling** is the ADR 0243 rule: a result carries the matched kind from `src_mask`; at hydration the page is rendered from the authoritative names, and a matched term that is not among the current normalized names returns `matchedStale: true` and a counted `indexLag`, never dropped, never shown as a normal match. A **missing** term is visible only to the parity report.

### 4. Queries, ranking and pagination (inherited from Film)

`q` (at most 200 characters, at most 8 tokens after normalization), `limit` 1 to 50 (default 25), opaque `cursor`, owner-Access protected, registered in `tests/get-write-audit.mjs` with no baseline entry (ADR 0107). Matching: **true normalized substring** (a token of three or more characters is a substring verified against the full name; one or two characters match as a word prefix), **all tokens within one name**; ranking tiers exact, prefix, substring; default **relevance**, optional **alphabetical** by display name; **browse** of the whole catalog with no text and no filter in alphabetical order; one result per `person.id`; the same index-order resumable traversal, driver recorded in the cursor, empty intermediate pages carrying `next`, `next` absent only at exhaustion. The cursor binds sort, direction, driver, phase and authority scope. These semantics are **inherited from ADR 0243 and are not a new owner choice**; the Film regression tests in S4 prove the shared traversal code did not change Film behaviour.

**Typed id and key input (pure, no lookup):** `person:<opaque>` (canonical id candidate), `tmdb_person:<n>` / `tmdb_person_<n>`, `letterboxd_person:<code>`, `wikidata:<Q…>` (key candidates resolved by `resolvePersonByKey` with the writers' holder function), a role-neutral or legacy roleId of the form the snapshot used (`person:actor/<n>`, `person:director/<n>`: a record id, resolved to the Person that holds that record, so every existing roleId bookmark still works). Any other text is a name query only. A key or id verdict (`resolved`, `redirected`, `ambiguous`, `unknown`, `unavailable`) is a typed item in the envelope and never fails the name results.

### 5. Detail, filmography, enrichment and portrait status

`GET /api/admin/person-id/<segment>` (the final route names are an engineering choice; the **contract** is below) returns `{contract: "admin-person-detail/1", verdict, …}` composed from the S7 reader and nothing else: `readCanonicalPerson` (preferred name, status, tier, conflicts, aliases with `partial`, keys with effective, trusted and conflicting state, roles, member records with native keys, `formerIds`, portrait with provenance and license), the Person Enrichment state (name and portrait status reasons from `person_enrichment_state`), and the member-record list. The **back-filmography** is `GET /api/admin/person-id/<segment>/filmography` over `readPersonFilmography` (one seek per distinct Film, keyset, cursor bound to the membership digest, ADR 0242 role semantics), hydrated with the canonical Film display read; a credit that names a retired Film makes the page a typed `unavailable` (`person_filmography_noncanonical`) and is **never repaired on GET**.

**Typed verdicts, every one a distinct state:** `found`, `redirected` (with the survivor and the requested id), `absent`, `ambiguous` (key), `conflict` (name or key conflict shown as such), `unavailable` (held marker, schema not ready, fence, budget, fault), `invalid` (malformed id). The reader **reports and does not enforce** `canonical_person_authority.mode`: Admin **branches on it** and answers typed `unavailable` with reason `person_authority_legacy` when the mode is not `canonical`, **never a programme fallback**.

**Redirect, merge and split ambiguity.** A cursor taken before a merge or split meets a different membership digest and fails `person_cursor_stale` (typed, not an empty complete list); a redirect during a filmography walk is reported; a Person split into two between requests is a stale cursor, never a mixed page. These are named regression cases (S4 acceptance).

**While the index is unbackfilled, Admin shows typed `unavailable`.** Until the activation gate (parity report with no skipped range) the search route answers `{state: "unavailable", reason: "person_search_index_unbuilt"}` for name queries. The concrete marker: the term tables are absent, **or** the one-row readiness marker of the same derived table family is not `open`; only the reconciler sets it to `open`, and only on a parity report with no skipped range; **id, key and roleId lookups and the detail and filmography routes keep working** (they use `person_record`, `person_redirect` and the S7 reader, not the term index). **No programme fallback and no legacy-cache fallback**, so the old and the new contract can never silently disagree. The UI shows the typed reason and the unaffected lookups.

### 6. The owner editor on the canonical Person: names, aliases and key rows

The existing write authority is reused; no second route, no second authority, no new write API (card constraint). All writes go through the authenticated name-review route family (Origin check, action header, JSON), `registerOwnerDecision` and `applyOwnerCommand` with receipts, and the fenced writers.

**Name and alias review: concrete writer, verified by reading the code.** The fenced owner-authority writer is `recordPersonState` in `src/canonical-person-state.js`: an `authority: owner`, `status: reviewed` localization state replaces a stored reviewed name (`replacesStored`, `reviewedWrite`), is never downgraded by a lower tier (`guardReviewed`), and is written to `person_dimension` through `LOCALIZATION_UPSERT` in one fenced batch with a revision bump. **Reaches S7:** `nameFacts` in `src/canonical-person-reader.js` reads `person_dimension` of every member record (`person_record r JOIN person_dimension d ON d.person_id = r.record_id AND d.dimension='localization'`), and `person_record.record_id` **is** the legacy `person.id` the state writer keys by (migration 0058); `preferredName` ranks the `owner` tier first. So a **preferred-name owner decision written through `recordPersonState` on a member record's `person` row is read by S7 as the owner name, for a Person that is not in any programme.** The review subject is built from `readCanonicalPerson` (member records, current names), not from the snapshot; the carrier record is the deterministic first native member record.

**Gap found by the same read (minimal extension).** `recordPersonState` writes aliases to the legacy `person_alias` table, which S7 does **not** read (S7 aliases come from `person_record_alias`). Therefore `preferred` reaches S7 as is, but an owner `add_alias` does not. The minimal extension, in S6a: one statement in the same fenced owner batch inserting a `person_record_alias` row (`kind='name'`, `source='owner'`, `type='owner'`) on the carrier record, plus the unit rewrite of decision 3. If review of S6a finds that no single fenced statement can carry it safely, `add_alias` is answered typed `unsupported` and is a follow-up; `preferred` is not blocked by it.

**The legacy snapshot overlay (`owner_review_entry` / R2 keyed by roleId) is not the canonical write.** S6a re-bases the review subject on S7 for non-programme Persons and states, per old overlay entry, whether it is migrated or retired; retirement of the snapshot-bound review path for canonical Persons is part of S6a's disposition table (the legacy path keeps serving legacy mode only), with an exit condition and proof.

**Key row reject and reverse; detach (split).** Supported by the existing `reject`, `reverse` and `detach` decisions, receipted and stale-checked; native rows are fixed (ADR 0242), the native-closed split rule applies unchanged.

**No-write preview for every material identity operation.** `planOwnerCommand(env, decisionId)` needs an **already registered** decision (`ownerDecision(snapshot, id)` throws otherwise), and registration stores an owner decision, so it cannot be the preview. The contract therefore adds a **pure plan-from-input function** `previewOwnerCommand(env, input)` that takes the unregistered candidate command (action, personIds or recordIds, key row, expected revisions), reads the current state with SELECTs only, runs the same planners the writers use (`planMerge`, the split regrouping, the holder function) and returns the exact consequences: records and keys that move, claim recomputation, Persons that change, redirects that would be written or retired, the revision pins, and a **preview digest**. Nothing is stored, no decision is registered and nothing is written (read-route audit, no baseline entry). Registration then happens only on confirmation, carries the preview digest, and is refused if a fresh plan no longer yields that digest or a captured revision is stale (never refreshed).

### 7. Merge ("identity same") and its undo, in this card

In the card text, "different" means a key row **rejection** or a native-closed **detach** (ADR 0242 has no stored `different` verdict); the UI never offers a standalone "different" button.

**Where owner `same` evidence lives (verified).** It is the `roleLinks` of the `owner_review_entry` rows (`kind='person'`), read by `readOwnerPersonSnapshot` and judged by `mergePersons` through `ownerIncident` (an incident link that leaves the set refuses `person_merge_unproven`). The snapshot is pinned in a writer batch by `ownerSnapshotStatements`: the `owner_review_authority` row (`mode='d1'`, the generation), no `person` entry at another generation, and the exact `person` row count. The owner-review writer (`src/owner-review-d1.js`, `OwnerReview.commit`) owns the marker discipline of those rows (generation, `writes`, `owner_review_cas`).

**Merge: two ordered steps; the membership batch never writes `owner_review_entry`.** An earlier draft of this record said the merge batch stores the decision as `same` evidence; that is withdrawn: a direct INSERT from the membership batch would bypass the owner-review writer's marker discipline and break the pin. The contract is:

1. **Evidence first, through the owner-review writer.** The confirmed `merge` decision is written as owner `same` `roleLinks` (and the decision entry) by the owner-review writer under its own generation and CAS discipline. This is the only writer of that evidence. It changes no membership.
2. **Then `mergePersons` with a new `ownerDecision` input**, mirroring `splitPerson`'s `ownerCommand`: it re-reads the owner snapshot, verifies the stored decision is exactly the registered `merge` decision (survivor, source ids, a revision **per Person**), judges it with the existing `ownerIncident` rule and pins it with `ownerSnapshotStatements` in its own fenced batch. Today it refuses any caller `decisions` (`person_owner_authority_unavailable`) and has no such input; that refusal stays for every other caller.

The two steps are **not one atomic batch** (two different authorities); the failure modes are stated, not hidden: if step 1 commits and step 2 fails or is refused, only evidence exists, no membership changed, the preview lists it as pre-existing evidence on a retry, and the owner may revoke it (a `revoke` of the link through the owner-review writer). A stale snapshot between the steps makes step 2 refuse (`person_merge_unproven`/`film_person_precondition`) with nothing written. Legacy `roleLinks` written by the old name-review `roles[]` are not converted implicitly: the preview lists them, and the owner's confirm writes a decision of record.

**The undo also revokes the owner `same` links (chosen: revoke, not exempt).** Surviving `same` roleLinks from merge step 1 would (i) make `ownerDecisionConflicts` flag `detach_of_same` and registration (`canonical-person-owner-registration.js`) refuse the undo decision, and (ii) let the resolver and the owner-basis merge silently re-merge the restored pair. The conflict check is therefore **not exempted** for `reverts`; the evidence is removed instead. The undo is two ordered steps, the mirror of the merge:

1. **Revoke first, through the owner-review writer, which is itself an extension.** `src/owner-review-d1.js` exposes only `commit({expectedRevision, document})`, a whole-document replace under a generation CAS; it has no revoke. The extension is an **owner-review revoke**: read the current document, remove the merge decision's `same` `roleLinks`, mark its decision entries `revoked` (a new schema field: `decisionOf` today accepts only the actions `reject`, `reverse` and `detach` and strips unknown fields, so the marker and a `merge` action both need `decisionOf` and the entry validators extended; a revoked entry stays as history and is excluded from the evidence `ownerIncident` judges), and `commit` it with the read revision as `expectedRevision`. Revoke is idempotent. It changes no membership.
2. **Then register the undo decision and run `splitPerson` with `reverts`.** **The revoke bumps the owner-review generation, and `ownerSnapshotStatements` pins that generation**, so step 2 **re-reads the owner snapshot after the revoke and pins the NEW generation and row count** in its batch. The **preview digest binds to the command, the consequences and the per-Person revisions, and to the owner-review state as `(links to revoke, decisions)` content, not to the pre-revoke generation number**, so an undo is not stale merely because its own revoke advanced the generation; a change to the owner evidence by anyone else changes that content and makes the undo stale. Registration now passes the conflict check because the links are gone, and **fills `recordIds` from the ledger member set** (`person_merge_member` of the merge), so `decisionOf`'s detach branch, which requires `recordIds`, stays valid and the writers' `ownerCommand` predicate (`recordIds` equal to `separate`) is unchanged; the decision additionally carries `reverts`.

Failure modes: revoke committed and the revert fails or is refused: the merge stays in force (membership is stored and is never re-derived from links), only its evidence is gone; the preview shows "evidence already revoked", the retry is idempotent, and the owner may instead re-confirm the merge. The reverse order (revert first) is **rejected**: a failed revoke after a successful revert would leave restored Persons with live `same` evidence. After an undo, **a later resolver or reconciler pass never re-merges on its own**: membership changes only through a command, and an owner-basis merge needs a new owner `same` decision. Non-owner evidence (native or bridge keys, co-credits) is untouched and may again propose the pair through the existing same-key and bridge bases exactly as before the owner merged them; the owner's statement "these are different" is a key-row rejection or a detach (ADR 0242), not the undo.

**Undo restores the ORIGINAL prior Person ids (owner decision: exact restoration, not a new id plus a redirect).** `splitPerson` today regroups the separated records with `planSplit`, mints fresh ids with `mintSplitPersonId`, asserts no `person_redirect` exists for any involved id, and `mergePersons` leaves the source id as a redirect. Same-id undo therefore needs a **distinct revert path** in `splitPerson` (selected by `reverts`), which does **not** reuse the free-detach grouping:

1. **Ledger-derived restore groups, no regrouping, no minting.** The groups are `person_merge_member` of the merge grouped by `from_person_id`; each group's Person id **is** that `from_person_id`. `planSplit` and `mintSplitPersonId` are not called on this path (the resolver may legitimately still link the records; the undo is the owner's exact reversal of an owner command, not a re-judgement). A caller `separate`, if given, must equal the full member set or is refused.
2. **Assertions relaxed only on this path.** The assertion "no `person_redirect` for any involved id" is replaced by its exact converse: every restored id **is** currently a redirect whose target is the survivor (or is repointed to it under rule 3), and each is deleted in the batch; the "fresh id, never a retired one" rule does not apply. The restored `person` rows must exist (the merge never deletes them) and hold no records.
3. **Redirect repointing is restored by a derived rule.** `mergePersons` repoints redirects that already pointed at a retired Person (`to_person_id IN losers -> survivor`), and `person_merge_member` records only record moves, so the prior target is not in the ledger. Rule (no new schema): a redirect `C -> survivor` at undo time is restored to `C -> B` (B a restored id) **iff** the ledger shows an earlier, unreverted merge M0 whose survivor was B and whose members came from C (reached through `parent_merge_id` and `person_merge_member.from_person_id`); if that derivation is ambiguous or absent for any such redirect, the undo is refused `undo_not_exact`. `latestMerge` returns one parent across all listed ids (`ORDER BY seq DESC LIMIT 1`), so for a **multi-loser** merge the ledger chain is not unique per redirect and this rule **over-refuses** (safe, never wrong). It is expected to be insufficient for multi-loser merges: the **likely required fallback is one ledger child table recording the repointed redirects per merge**, an additional schema item with its own owner-assigned number at delivery. S6b decides it with evidence; until then the over-refusal is the documented behaviour.
4. **Fences of the revert path.** The revert path has no `planSplit` neighbourhood, so it cannot use the neighbourhood-derived `outsideFence`. It keeps `identityFence` over the survivor and `filmFence` over the Films of the moving credits (`movingCreditFilms`), and replaces `outsideFence` by ledger fences (the existing `memberFence` family): the member records equal the ledger set and are all held by the survivor, every restored `person` row exists and holds no records, the redirect rows are exactly those derived by rule 3, and no `person_merge` descendant exists. **Revisions:** the survivor's revision is the one the owner saw; the restored ids' current revisions (the merge bumped each of them) are **read and pinned at registration** and fenced at those values in the batch, **not** at expected 0 as the fresh-id split path does.
5. **Same fenced batch**: restored memberships, deleted redirects, repointed redirects, `person_merge.reverted_by`, the split's own member rows, key-claim recomputation for all involved ids, revision bumps and the term-unit rewrite of every involved Person.

**`undo_not_exact` is the complete refusal set** (typed, listing what blocks it; checked at registration and again in the batch): the merge is not `kind='merge'`, is already reverted, or its survivor is not the named Person; **any member record is no longer held by the survivor** (a later merge of the survivor into **another** Person, or a later detach or split of a record; the existing `parentGuard` covers only the survivor's own ledger, so this is an added assertion over every member record and every restored id); a later merge or split has a ledger descendant of this merge (`parent_merge_id`); **a Person-level fact written after the merge whose scope spans records of more than one restore group** (`planFactScopes` would transfer it to none, a silent loss, so it refuses and lists it); the redirect rule 3 is not derivable. Newest-first is the owner procedure for blockers; the UI names the blocking operation.

**What is and is not restored (the precise guarantee).** Restored: the prior Person **ids**, each Person's **record membership**, the prior **redirects**, the ledger (`reverted_by`), and the claims recomputed from them. **Every record-level fact travels with its record,** including facts written **after** the merge (aliases, name facts, localization sources, portraits, external-id rows, credits, enrichment state are all keyed by `record_id` and move with it in the child-table updates), so a post-merge write is not lost and is not rolled back. **Not restored:** Person **revisions** (monotonic: the merge bumped every involved id and the undo bumps them again; the undo is fenced on the current revisions the owner saw, so a record-level write after the merge, which also bumps the survivor, does not by itself block an undo, but a write **after the owner's preview** makes that undo stale: the pinned revisions no longer match and the owner re-previews) and `updated_at` times. "Matches the pre-merge state" therefore means ids, membership, redirects and record-level content as of the undo, **not** a time machine of the Person row.

**Preview, registration and decision shape.** The merge planning in `mergePersons` (neighbour evidence, `humanOf`, the proof, the digest inputs) is inline today. It is refactored into a **reusable read-only planner** (`planMerge` evidence stage, e.g. `readMergePlan(env, input)`) called by both `mergePersons` and `previewOwnerCommand`, so the preview cannot drift from the writer; a revert has the analogous `readRevertPlan`. The **preview digest is distinct from the ledger `evidenceDigest`** (which records the evidence a command was judged on): the preview digest hashes the command, its consequences and the pins (per-Person revisions, owner snapshot generation and row count) and is what the confirmation is bound to. `decisionOf` today carries one `personId` and one `revision`; a merge decision carries `{action:'merge', survivorId, personIds, revisions:{personId: revision}}` (one revision per Person, validated against exactly `personIds`), an undo carries `{action:'detach', reverts:mergeId, personId, revision, revisions:{restoredId: revision}}` (the survivor's revision plus one revision per restored id, read and pinned at registration, validated against exactly the ledger's restore set); both validate in `decisionOf` and are matched by the writers' `ownerCommand` predicate.

**ADR 0236 amendment this requires (surfaced, not silent).** ADR 0236 decision 1 says a Person id "is never reused" and the writers mint a fresh id for every split. Same-id undo returns an id that a merge retired. This record therefore **amends ADR 0236 decision 1 narrowly, on acceptance only**: an id retired by a merge may be restored **only** by the exact undo (`reverts`) of that merge, to the same human's records, and for no other purpose; free detach, split and admission keep minting fresh ids. It does not change ADR 0242. Without the owner's acceptance of this amendment, S6b cannot start and the undo falls back to a fresh-id split plus the redirect (the alternative the owner already rejected for undo).

**Lossless merge/split fixture requirement (Admin path).** A dedicated fixture proves, **through the Admin route and the shared writers, not only the offline script**: merge two Persons with distinct names, aliases, external keys (trusted, conflicting, bridge), portraits and credits across Films; assert that no record, alias, key row, credit, portrait source or enrichment state is lost or rewritten, the survivor's term unit equals the unit rebuilt from authority, old ids resolve through `person_redirect` and old names find the survivor; then undo with `reverts` and assert, with no post-merge writes, that the restored Persons **equal the pre-merge state: the same ids (the source id is back, its redirect retired, a prior redirect C to the source restored), the same records, evidence, names, keys, portraits, filmography pages and term units** (revisions and times excepted); with record-level writes after the merge (alias, name fact, portrait, credit), that each travels with its record; with `person_merge.reverted_by` set, both commands idempotent on replay with the same decision id. Separate cases: stale revision, id reuse, receipt replay, an undo blocked by a later merge into another Person, by a later detach, by a spanning Person-level fact, by an underivable redirect restore, an undo whose `separate` differs from the member set, a three-Person merge undone as one unit, evidence written but merge step refused (retry and revoke).

### 8. Reads that stay distinct and the retirement of old paths

`docs/reference/api/d1-catalog.md`: **the contract does not change** by this record (no catalog route and no catalog table is added; the Person reader is registered under the Admin routes only). If S4 also exposes the shared reader through the catalog, S4 updates that reference in the same PR.

| Replaced or changed path | Disposition | Exit condition and proof |
| --- | --- | --- |
| Admin `GET /api/admin/people`, `/people/<id>` programme-snapshot search and detail | Name search and detail migrate to the new routes for canonical mode. The **queues, health and programme-subject views keep the pinned snapshot** until their own card (same split as Film) | Admin finds, with one fixture, a non-programme Person by name, alias, key and id; programme queues unchanged |
| Admin Person UI (programme list + name form) | Replaced by search, detail, filmography and owner-editor panels (S5, S6) | UI QA desktop and mobile; no read of the snapshot for a canonical Person |
| Snapshot-bound name review and its R2 overlay for canonical Persons | Re-based on S7 (decision 6); the overlay is retired for canonical mode with a per-entry disposition | S6a disposition table and tests |
| Role-neutral lookup by programme roleId only | A roleId remains an accepted **input** (decision 4), no longer the boundary | roleId bookmark fixture |
| A Film-index regression through shared traversal code | Not allowed | Film regression tests in S4 are blocking |

No public Person page; no new second authority; the Film tables are untouched.

### 9. Activation is not decided here

Production activation, **each needing its own operation-specific owner GO**: applying the numbered migration; enabling the Person Enrichment scope that today makes the owner commands answer `scope_off`; opening the writer route; running the backfill or reconciler; opening the Admin read route in production; deploy. Merge of a PR or routine delivery grants none of them. Code ships dark: tables absent means the writers' index step is a no-op and the routes answer typed `unavailable`. The owner-command route stays refused (`scope_off`) in production until separately enabled; "dark, proven on fixtures, read-only live readback" is the delivered acceptance of the code slices.

### 10. Delivery graph (no card is created, no SQL number reserved)

```mermaid
flowchart LR
  ADR["S0 ADR 0270 (this record)"] --> S1["S1 migration + pure builder<br/>(+ D1 query-plan fixture)"]
  S1 --> S2["S2 writer maintenance seam<br/>+ writer-inventory test"]
  S2 --> S3["S3 reconciler / backfill planner<br/>(execution = separate GO)"]
  S1 --> S4["S4 shared reader + Admin routes<br/>(search, detail, filmography, status)<br/>Film regression + typed-state tests"]
  S4 --> S5["S5 Admin UI desktop + mobile"]
  S4 --> S6a["S6a name/alias review +<br/>reject/reverse + detach (preview)"]
  S5 --> S6a
  S6a --> S6b["S6b merge + undo (reverts)"]
  S3 --> S7["S7 closeout: evidence,<br/>bounded-workload, owner acceptance"]
  S5 --> S7
  S6b --> S7
```

| Slice | Content | Dependencies |
| --- | --- | --- |
| S0 | This ADR; doc updates | none |
| S1 | Inert schema (derived, droppable), pure builder with the bounds of decision 3, **D1 query-plan fixture within D1 limits**, and an **early unit-batch-size fallback test**: the 8 897-row maximum unit against the real D1 statement, parameter and byte limits first, lowering the cap if it does not fit one fenced batch, before any writer slice (S2) depends on the bound. Schema apply is a **separate GO** | ADR accepted |
| S2 | The writer maintenance seam in every Person writer, the **writer-inventory test**, dark while tables are absent | S1 |
| S3 | Reconciler and backfill planner (dry-run, bounded, resumable, parity report). **Execution = separate GO** | S2 |
| S4 | Shared `person-search` reader, Admin routes for search, detail, **paginated filmography**, enrichment and portrait status; GET zero-write; mode branching; typed redirect/merge/split ambiguity tests; **Film regression tests**; can start in parallel with S2/S3 on fixtures | S1 |
| S5 | Admin UI, desktop and mobile rendered QA | S4 |
| S6a | Owner name/alias review on canonical Person (decision 6), reject/reverse, detach, each with the no-write preview and explicit confirmation | S4, S5 |
| S6b | Merge and undo (decision 7), **four extensions**: the `mergePersons` `ownerDecision` path, the `splitPerson` id-restoring revert path, the owner-review revoke (with the `revoked` entry marker), and the `decisionOf` shapes (`merge`, `reverts`, per-id `revisions`, `revoked`), **dedicated lossless merge/split fixture on the Admin path** | S6a |
| S7 | Closeout: acceptance evidence, bounded-workload evidence, readback, owner visual and product acceptance. Deploy and activation only with operation GOs | S3, S5, S6b |

### 11. Not decided here

Index physical names and the migration number; cursor encoding; the exact value of the name and length caps (provisional, S1 evidence); the reconciler cadence; the final route spellings; UI layout; any production activation. The single Accepted-record amendment is ADR 0236 decision 1 (decision 7, effective only on acceptance of this record). ADR 0242's vocabulary (no stored `different` verdict) and ADR 0243's Film contract are used as they are.

## Alternatives considered

Concepts B, C and D of the Concept Review table above, evaluated in the AIR-982 concept brief against the delivered AIR-936 Film path; only those. A parallel Admin write API was not considered because the card forbids it.

## Consequences

- **One authority, indexed and role-neutral:** any admitted Person is found by name, alias, key, id or roleId; the programme snapshot stops being a boundary.
- **Cost:** a new derived table with bounded units (at most 8 897 rows per Person), a writer inventory over every Person writer (each pays one unit rewrite), a backfill (largest slice, as for Film), and four extensions on the owner path: the `mergePersons` `ownerDecision` path, the `splitPerson` id-restoring revert path, the owner-review revoke with its `revoked` entry marker, and the `decisionOf` shapes (`merge`, `reverts`, per-id `revisions`, `revoked`).
- **Risk:** merge from Admin is irreversible in practice; mitigated by the no-write preview bound by digest, the explicit confirmation, the exact-ledger undo and the lossless Admin fixture; the first production merge is itself under the activation GOs of decision 9.
- **The unit-size bound is a hard design limit**, not a tuning parameter: a Person beyond it is `indexed_partial` and visible, never silently incomplete.
- **Compatibility:** Film behaviour is unchanged (blocking regression tests); legacy mode keeps the old Admin paths and Admin never falls back to them in canonical mode.

## Recovery and migration boundary

- The index is derived and droppable; dropping it makes name search typed `unavailable` and leaves every other contract intact. Code rollback reverts no D1 data, no schema, no authority marker.
- A merge is reversed only by the exact-ledger split of decision 7; a free detach is not an undo. Owner name decisions are reversible by a later owner decision; the superseded value stays as a conflict or alias fact.
- Every production step (migration apply, scope on, route open, backfill execution, route enable, deploy) is a separate operation-specific owner GO. This ADR authorizes none of them.

## Evidence

- **Original decision:** Product Owner direction relayed in the AIR-982 coordination session on 2026-12-21 (Concept A; merge in scope; undo as exact reversal); the Controller records the final ADR decision on the PR.
- **Implementation:** S4 (AIR-982) delivers the shared `person-search/1` reader, `admin-person-detail/1`, `admin-person-filmography/1` and their Admin routes over a narrow index seam aligned with S1 (`src/person-search-index-access.js`); the seam uses the S1 staged schema. Evidence: [AIR-982 S4](../evidence/air-982-s4-admin-person-search-2026-12-21.md). S5 (AIR-982) delivers the read-only Admin Person UI over those routes ([evidence](../evidence/air-982-s5-admin-person-ui-2026-12-22.md)). S6 owner editor is not delivered.
- **Dated verification:** code read at `main` `4febb5ed` (`src/canonical-person-reader.js`, `src/canonical-person-state.js`, `src/canonical-person-owner*.js`, `src/admin/read.js`, `src/admin/person-name-route.js`, migration 0058); the concept brief of AIR-982. No production state read.
- **Uncertainty:** live `canonical_person_authority.mode`, the Person Enrichment scope and the writer route state were not read; the catalog size and name skew of Persons are not measured; the unit-size caps are provisional and the 8 897-row maximum unit against the actual D1 batch limits is unproven; whether one fenced statement can carry the owner alias safely is to be proven in S6a.

## Follow-ups

S1 to S7 as in decision 10; the Trello cards are created by the Coordinator. Cross-domain Admin ADR: AIR-868. Current state belongs to Trello and GitHub.
