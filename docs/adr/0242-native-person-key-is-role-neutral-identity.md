# ADR 0242: A native Person key is the identity of a source record; bridge evidence only proposes links, and a wrong link is corrected by detaching its records

**Status:** Accepted
**Date:** 2026-12-05 (revised after the independent review of the same day)
**Decision date:** 2026-12-05 (Europe/Madrid). Selected option: **A, Accepted**, the design and delivery plan reviewed at `94492e8`; the ADR text is unchanged at the later head `9df7521` (a merge of `main`). The Product Owner stated in chat: «Моё решение по ADR 0242, HEAD 94492e8: A — Accepted. Утверждаю архитектуру и план поставки.»
**Approval source:** [Product Owner decision recorded by the Delivery Controller](https://github.com/vladimino/iptv-watchlist/pull/1249#pullrequestreview-6203378154). Earlier direction: [owner entry on the card](https://trello.com/c/iDNPq83Z#comment-6b13e181b5f29fbd2a4f7deb)
**Related work:** [AIR-754](https://trello.com/c/iDNPq83Z), [AIR-747](https://trello.com/c/KJoj97xA), [AIR-753](https://trello.com/c/Bup7QFXQ), [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [PR 1247](https://github.com/vladimino/iptv-watchlist/pull/1247) (O1 operator that pins `0058`)
**Supersedes:** None. Amends ADR 0236 decisions 1, 2, 3, 11 and 12 only; ADR 0236's original acceptance and its unaffected scope stand
**Superseded by:** None
**Amended by ADR 0276:** Amended narrowly by [ADR 0276](0276-same-film-original-name-links-letterboxd-and-tmdb-person.md) (Accepted 2026-12-23; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1938#issuecomment-7973705137)): bridge trust and admission: the same-film `original_name` rule is a second way to trust a bridge, and a new TMDB record joins the Person that already claims its native key

## Context

Confirmed from the repository on 2026-12-05 (no census, no production read, no provider call):

- **Delivered S1/S2 treat any shared key as something that can be put in conflict.** `person_key_claim_evidence` (`migrations/0058_canonical_person.sql`) and `claimStatements` (`src/canonical-person-store.js`) refuse a claim when **any** evidence row of `(scheme, value)` is `conflicting`; the resolver (`src/domain/canonical-person.js`) quarantines the whole key; `correctKeyConflict` must clear every conflicting row of the key together.
- **The real failure class is a bridge, not a native collision.** Native TMDB `190` belongs to Person A. A bridge on record B, whose own native id is `191`, wrongly asserts `190`. B's link is wrong; A's identity is not in doubt. Today the key `tmdb_person:190` would be quarantined as a whole, A's claim removed and A's actor and director records no longer grouped or resolvable by that key.
- **The only conflict fixture is manufactured.** `tests/canonical-person-membership.mjs` builds `tmdb_actor/190` against `tmdb_director/190` by setting `conflicting: true` on one row. [AIR-44](../evidence/film-person/air-44-canonical-person-2026-10-30.md) (2026-10-30, 19,189 records, historical, not a proof about future data) found 169 `same_key` links and no conflicting or ambiguous evidence.
- **Claims cannot be populated before O3.** `person_key_claim_enforced` refuses every claim insert while `canonical_person_authority.claims` is `off`, and the writers only recompute claims when it is `enforce`. ADR 0236 decision 11.4 says O2 recomputes claims, and 11.6 flips enforcement in one batch: with the table empty until then, that batch would have to create every claim at once.
- **`0058` is not applied** (O1 pending; the operator in PR 1247 pins the file by SHA-256 and Git blob). Settling the target schema now costs a revised unapplied file and a re-pin, not a teardown migration.

The problem is therefore not "reconcile a hypothetical native-key conflict" but "the model lets the weakest evidence (a bridge assertion, an owner `different`) revoke the strongest (a source's own person id)".

## Decision: the minimal contract

Three facts, each with one owner, and no new evidence lifecycle.

**1. Native identity: a function of the source record.** The record id carries the source's own person id: `person:tmdb_actor/<id>` and `person:tmdb_director/<id>` give `tmdb_person=<id>`; `person:actor/<slug>` and `person:director/<slug>` give `letterboxd_person=<slug>`; `person:role/<text>` gives none. A row `(record_id, scheme, value)` is **native** exactly when `(scheme, value)` equals that function of its own `record_id`. Native status is derived from the actual record identity, never from the caller's flags, the scheme alone or the `obtained` column (which keeps the first observation as provenance and is not used to classify).

- Records of one native key are one human; the key is the identity of the human, not a numeric cohort. Native rows are never `conflicting` and never untrusted; a writer refuses such a row (`person_native_key_fixed`).
- `person_key_claim` is the **one unique authoritative mapping** `(scheme, value) → Person`. **Native first:** a native key always resolves to the Person that holds the records carrying it (direct `tmdb_person=190` resolves to A), and no other row of that `(scheme, value)` takes part in deciding it, however it is trusted and before any owner rejects it. A bridge-only key (`imdb_nm`, `wikidata`, or any key no native record carries) maps to the Person of the compatible **resolved** group. Evidence rows stay per record as provenance; raw assertions are kept.
- Grouping is **direct identities first**: native records of one key form one human before any cross-source evidence is read. Two distinct native values of one scheme (two TMDB ids, two Letterboxd slugs) are never joined by weaker evidence: that pair is a computed `conflicting_keys` candidate.

**2. Bridge evidence: an assertion about a link; it proposes a union of native groups.** `external_bridge`, TMDB `external_ids` (`imdb_nm`, `wikidata`), Wikidata statements, `co_credit` and an owner `same` propose that two records, or the native groups they belong to, are one human. The resolver **accepts the union** when the evidence is corroborated under the existing trust rules, compatible with the native ids (no two distinct native values of one scheme end up together) and compatible with the owner decisions that apply. Two records that today have different Person memberships are not contradictory evidence: the positive case is the normal one. A bridge row is never a competing owner of a native key.

- Only a genuinely contradictory or ambiguous association stays unresolved: the union would put two distinct native values of one scheme together, an applicable owner `different` forbids it, or the key has competing plausible targets. That is a **computed** `conflicting_keys` or ambiguity candidate: no link, and the mapping is derived from the resolved membership, never by letting pre-merge Person ids veto a link. Nothing is stored for it.
- A specific wrong assertion is **rejected per row**: that one evidence row is marked `conflicting` (the existing column, one provenance event, so a re-observation does not re-trust it). Rejection never touches other rows of the key and never removes a native claim. There is no whole-key quarantine, no per-key correction generation and no completeness rule over every conflicting row.
- Trust of bridge evidence is unchanged from ADR 0236 decision 2 (forward and reverse statements must agree, otherwise the row is untrusted evidence). This record adds no mandatory external call, no lookup and no re-verification.

**3. Correction of a wrong link: reversible membership change.** A wrong cross-source merge is corrected by detaching the wrongly linked source contribution with the existing `splitPerson` and ledger. The separated set must be **closed under native keys**: all records of a native key move together (B's actor and director records leave A as a pair; a native actor/director pair is never torn apart). `person_split_shared_key` becomes `person_split_native_key` for a set that is not closed.

- An owner `different` between records that share a native key is not an identity decision: it is reported as the informational issue `owner_different_native_key` and changes nothing. An owner `different` between records joined only by bridge evidence rejects those bridge rows (decision 2) or detaches them (decision 3). The owner writer itself stays card S5. S3 and O2 honour the owner `different` decisions that actually exist as constraints on bridge unions, and an unexecuted legitimate `different` is never treated as applied; purely native grouping needs no S5.

### Scenarios and what each needs

| Scenario | Handled by |
| --- | --- |
| Actor and director records of one TMDB id | Native key, one claim; no conflict state |
| A TMDB record and a Letterboxd record, different Persons today, share an independently corroborated `imdb_nm` or `wikidata`, with no contradictory native id and no applicable owner `different` | The bridge proposes the union of their native groups; accepted; the bridge-only key maps to the resolved Person |
| Bridge on B (native 191) asserts `tmdb_person=190`, currently trusted, not yet rejected | Native first: direct 190 resolves to A at all times. The union would join two distinct native TMDB ids, so it is not made and a computed `conflicting_keys` candidate is reported; rejecting the row only stops the report |
| A shared bridge key whose union would put two distinct native ids of one scheme together, or has competing plausible targets | Computed candidate, no link; reject the wrong row |
| Wrong `co_credit` join of a Letterboxd record | Detach by `splitPerson`, native-closed set |
| Owner `different` on a shared native key | Informational issue, nothing changes |
| Rejected row re-observed by the source | The row keeps `conflicting`; a corrected assertion is a different `(scheme, value)` row |
| Owner rejected a row by mistake | Reversed by the same one-row command (S5 owner path), recorded as a provenance event |

No scenario needs a whole-key flag, a per-key correction generation or a separate evidence lifecycle.

### Disposition of the ten `0058` tables (before apply, revised file; no teardown migration)

| Table | Disposition |
| --- | --- |
| `canonical_person_authority` | Keep. Drop the independent `claims` column and its CHECK: enforcement is `mode = 'canonical'`. Claims are written from the first writer batch as a derived shadow; only the second-owner refusal is gated by mode, so O3 flips one mode and creates no claims |
| `canonical_person_cas` | Keep (batch fence, reused) |
| `person_record` | Keep (permanent source record, current membership) |
| `person_record_external_id` | Keep columns and primary key. `conflicting` now means "this one assertion was rejected". Add a native-fixed refusal (trigger or writer, chosen in the revision) so native rows stay trusted and non-conflicting |
| `person_record_alias` | Keep (lossless source scope) |
| `film_person_credit_record` | Keep (lossless credits, original ordinals) |
| `person_key_claim` | Keep as the unique authoritative mapping. Native keys: the holder of the native records, whatever other rows name the key (the all-trusted-holders test no longer decides them). Bridge-only keys: the resolved compatible group. Remove the whole-key `NOT EXISTS (… conflicting = 1)` clause from `person_key_claim_evidence` and `claimStatements`, replace the all-trusted-holders test by this precedence, and remove the claims-off refusal trigger. SQL and transaction form are delegated to S1b/S2b |
| `person_redirect` | Keep |
| `person_merge` | Keep (append-only ledger; bases unchanged; `split` serves link correction) |
| `person_merge_member` | Keep (membership history that makes detaching a wrongly linked contribution reversible) |

### What S1/S2 can delete or simplify

- Resolver: whole-key quarantine for conflicting rows and for an owner `different` on a shared key; `owner_key_conflict`.
- `src/canonical-person-membership.js`: `readKeyConflict`, `keyFence`, `correctKeyConflict` (lines 414 to 557 in total); `quarantineKey` becomes a per-row rejection that refuses native rows; the `claims === 'enforce'` branches lose their condition; `person_split_shared_key` becomes the native-closure check.
- `src/canonical-person-store.js`: `claimStatements` clause, the per-record conflict-generation logic in the replay proofs, and caller-supplied trust flags on native rows.
- Tests, docs and the migration test: the native conflict fixtures, the claims-switch cases and the matching sections of [canonical-person.md](../reference/domain/canonical-person.md).

### Delivery (after Acceptance only)

1. **S1b:** revise the unapplied `0058` per the table; coordinate PR 1247 (re-pin SHA-256 and Git blob, object and statement counts, readback expectations). The reviewed operator of PR 1247 can be delivered independently and is re-pinned when the revised schema is delivered; only the actual O1 application waits for the accepted schema and its separate GO. The earlier code review of PR 1247 stays independent feedback and the old file is not authorized to apply.
2. **S2b:** the simplifications above on the shared adapter, fence, receipt and audit; no new resolver.
3. **S3:** offline proof on realistic shapes (actor/director pairs, namesakes, missing ids, multi-source credits, dense co-credit, a wrong cross-source link and its detach, two distinct native ids, owner `same` shown as pending until S5). The 20 Persons / 90 records fixture is dropped. Work units are sized from indexed lookups and real data; a technical cap refusal means "resume with smaller bounded units", is never reported as unresolved identity and never excludes a valid large filmography or group. Only an unexecuted owner `same` is legitimately pending.
4. **S4, S5, O1, O2, O3:** a native collision always resolves by `same_key`; the owner writer applies decision 3's rules; O3 flips `mode` only. Each is amended coherently once this record is decided.

Out of scope: any edit to `0058`, code or ADR 0236 text before Acceptance; localization, credits and enrichment design; any production operation or census.

## Alternatives considered

- **A (chosen):** native identity from the record id, bridge evidence as link assertions, per-row rejection, detach with a native-closed split, `0058` simplified before apply.
- **B: keep decision 2 as delivered** and rebuild S3 fixtures around synthetic native conflicts. Keeps a path where the weakest evidence unseats a source id and a claims-off period that O3 cannot fill atomically.
- **A1: native rule only, keep whole-key quarantine and claim clauses for bridge keys.** Contradicts the failure class above: a bridge row naming a native key would still remove the native claim.
- **C: drop the `conflicting` column.** Per-row rejection then needs another persisted marker or a rule that trust never rises on re-observation; the existing column is the smallest representation. Rejected.

Recommendation: A.

## Consequences

- A source's own person id cannot be revoked by a bridge or an owner `different`; to act on a wrong link one corrects the link.
- Less machinery: no whole-key quarantine, correction generation or claims switch; O3 becomes a mode flip over an already derived claim table.
- Residual risk: a source emitting one id for two humans. A wrong source id is a source-data error corrected as a link correction (detach plus a different identity row), not a standing conflict state; nothing observed motivates more.
- PR 1247 and the migration registry entry need a coordinated re-pin; the pre-apply timing avoids a corrective migration.

## Recovery and migration boundary

Documentation only. No code, schema, flag, Task, backfill or production write follows from this record. Accepted status authorizes S1b, S2b and the revised S3 scope under ADR 0236's delivery rules and the stated coordination with PR 1247. It is not an O1 L3 GO or any production mutation authorization: O1 and later operations keep their own owner approval, and the old `0058` file is not applied.

## Evidence

- **Direction:** [owner entry on AIR-754, 2026-12-05](https://trello.com/c/iDNPq83Z#comment-6b13e181b5f29fbd2a4f7deb); [independent review of this PR](https://github.com/vladimino/iptv-watchlist/pull/1249#pullrequestreview-6202297898).
- **Code read:** `migrations/0058_canonical_person.sql`, `src/canonical-person-store.js`, `src/canonical-person-membership.js`, `src/domain/canonical-person.js`, `src/canonical-person-adapters.js`, `tests/canonical-person-membership.mjs`.
- **Dated verification:** [AIR-44](../evidence/film-person/air-44-canonical-person-2026-10-30.md), 2026-10-30, aggregates only; historical.
- **Uncertainty:** live data and provider behaviour were not read; the revision of `0058` (trigger or writer for the native-fixed refusal, exact statement counts) is settled in S1b.

## Follow-ups

S1b, S2b and the revised [AIR-754](https://trello.com/c/iDNPq83Z) scope; coordination with [PR 1247](https://github.com/vladimino/iptv-watchlist/pull/1247) and the S4/S5 acceptance wording; ADR 0236 now carries an `Amended by ADR 0242` line.
