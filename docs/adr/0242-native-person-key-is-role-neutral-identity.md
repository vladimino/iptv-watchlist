# ADR 0242: A confirmed native Person key is role-neutral identity; conflict handling is confined to bridge assertions and wrong links

**Status:** Proposed
**Date:** 2026-12-05
**Decision date:** not decided. The Product Owner confirmed the *principle* in chat on the card ("именно", 2026-12-05); that is direction, not the disposition of this record
**Approval source:** not documented ([direction on the card](https://trello.com/c/iDNPq83Z#comment-6b13e181b5f29fbd2a4f7deb), not a disposition)
**Related work:** [AIR-754](https://trello.com/c/iDNPq83Z), [AIR-747](https://trello.com/c/KJoj97xA), [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md)
**Supersedes:** None. Proposes to amend ADR 0236 decisions 1, 2, 3 and 12 only
**Superseded by:** None

## Context

Confirmed from the repository on 2026-12-05 (no census, no production read):

- **ADR 0236 decision 2** treats a shared trusted key as something an owner `different` can put in conflict: the key is then marked `conflicting` on the competing records, the claim is removed, an `owner_key_conflict` item is raised, and S1/S2/S3 acceptance must prove the key "cannot be silently re-claimed". The delivered S2 ([AIR-753](https://trello.com/c/Bup7QFXQ), `2c5a063`) implements this: `quarantineKey`, `correctKeyConflict`, the `person_split_shared_key` refusal and the `owner_key_conflict` resolver outcome. Conflict-related lines: about 60 of 558 in `src/canonical-person-membership.js`, 31 in `src/domain/canonical-person.js`, 9 in `migrations/0058_canonical_person.sql`, 88 in `tests/canonical-person-membership.mjs`, 23 in `tests/migration-0058-canonical-person.mjs`, 26 in `docs/reference/domain/canonical-person.md`.
- **The only conflict fixture is manufactured.** `tests/canonical-person-membership.mjs` builds `tmdb_actor/190` against `tmdb_director/190` by setting `conflicting: true` on one evidence row. Nothing observed two different people under one TMDB id.
- **Native keys are role-neutral by construction.** A native key is one the source emits as its own person identifier: `tmdb_person` from a TMDB credit, `letterboxd_person` from a Letterboxd credit page (decision 2). Source record ids exist for two roles only (`director`, `actor`; `ROLES` in `src/canonical-person-adapters.js`), so one native key has at most **two** records.
- **The audit that exists agrees.** [AIR-44](../evidence/film-person/air-44-canonical-person-2026-10-30.md) (2026-10-30, 19,189 records): 169 `same_key` links, 0 humans with two keys of one source, 0 `conflicting_keys`, 0 `ambiguous_co_credit`, no owner decisions, largest human 4 records (16 humans). It is five weeks old and was not repeated here.
- **The S3 acceptance inherits the artifact.** The S3 clarification of 2026-12-05 requires a persisted fixture of at least 20 Persons and 90 source records of one trusted key, plus more than 88 key rows and more than 8 Persons. That shape cannot come from a native key (at most two records) and is not seen in AIR-44.

The problem is therefore not "reconcile a hypothetical same-key conflict" but "an owner `different` on records of one native key is a request the model should not honour": it would split one human or invalidate the key itself.

## Decision (proposed)

### 1. Native same-key records are one human, with no conflict state

- Records whose evidence rows carry the same **native** trusted key (provenance: the source's own credit or person page, per row, not per scheme) are one human. `same_key` over a native key always merges; it cannot clash.
- No evidence row of a native key is ever marked `conflicting`, the key is never quarantined, and its claim is never removed to settle an owner decision.
- An owner `different` between records that share a native key is **not an identity decision**. The resolver ignores it for grouping and reports an informational issue `owner_different_native_key` (naming the key and records) so the owner learns it was not applied. It never splits, quarantines or un-claims.
- `splitPerson` refuses to separate records that share a native key (`person_split_native_key`). Because no native conflict can exist, nothing needs reconciling and no cohort is excluded.

### 2. Conflict handling stays where uncertainty is real

- **Bridge assertions** (Wikidata P4985/P345/P6119/P12383, TMDB `external_ids` carrying `imdb_nm` or `wikidata`, forward/reverse disagreement) remain untrusted until they agree and keep the existing `conflicting` flag, whole-key quarantine and correction. The rule of section 1 is **not** carried over to them.
- **Two different native values of one scheme** inside one human (for example two TMDB ids joined by `co_credit`) stay a `conflicting_keys` candidate: no join is made.
- **A wrong cross-source link** (a record joined to the wrong human by `co_credit` or a bridge) is corrected by detaching **that record** with `splitPerson`, justified by evidence against the link. Correcting a link does not touch the uniqueness of a native key.

### 3. What changes in delivery

| Item | Change |
| --- | --- |
| ADR 0236 decision 2 | The paragraph "Same-key conflicts are reconciled, never split unconditionally" and its S1/S2/S3 acceptance sentence apply to bridge keys only; native keys follow section 1 above |
| ADR 0236 decision 3 | `owner` evidence never overrides a shared native key |
| ADR 0236 decision 12, S3 | Offline proof uses realistic shapes: actor/director pairs of one native key, namesakes, missing ids, owner review (pending where S5 is absent), multi-source credits, dense co-credit, a wrong cross-source link, two native values clashing. The 20 Persons / 90 records of one key fixture is dropped. Baseline plus causal delta plan, watermark, validation query, rollback ledger and O2 preflight are unchanged |
| New small code card S2b (before S3 reconciliation proof) | Constrain `quarantineKey`, `correctKeyConflict` and evidence writes to non-native provenance; add `person_split_native_key` and `owner_different_native_key`; remove the native conflict fixtures; update the reference page. Migration `0058` needs **no** change: the `conflicting` column and claim triggers serve bridge keys, and the schema is not applied (O1 pending) |
| S3 bounds | Caps (8 Persons, 96 records, 88 key rows) stay as safety bounds. A group beyond them is a named `pending` entry of the plan, never silently dropped; it is expected only from dense co-credit, not from a native key |
| Falsifiable guard | The O2 preflight adds one read-only query: native keys with more than two records. A non-empty answer reopens this record before O2; no census is run now |

Out of scope: S1/S2 are not redone, migration `0058` is not edited, no ADR 0236 text is rewritten until this record is Accepted, and no production operation is authorized.

## Alternatives considered

- **A (proposed):** native-key rule plus conflict handling confined to bridges and wrong links. Removes the manufactured case and its acceptance burden; keeps protection where evidence can really be wrong.
- **B: keep decision 2 as accepted** and rebuild the S3 fixtures around synthetic native-key conflicts. Preserves a contract nobody observed a need for, and keeps an owner `different` able to unseat a source's own identifier. Cost: the fixtures above plus ongoing maintenance of the conflict paths for native keys.
- **C: remove `conflicting` entirely.** Simplest code, but a wrong Wikidata or TMDB `external_ids` mapping is a credible failure; the owner asked that the rule not be transferred to untrusted bridge assertions. Rejected.

Recommendation: A.

## Consequences

- An owner cannot separate two records of one native key. To act on a wrong link the owner corrects the link (section 2), which is the real error.
- Less code and fewer acceptance fixtures on a path with no observed cause; S3 proof reflects data shapes that exist.
- Residual risk: a source emitting one native id for two humans. Nothing in AIR-44 shows it; the O2 preflight guard and the S5 owner path (wrong evidence) are the response, not a standing conflict machine.
- S4 collision handling shrinks: a native collision always resolves by `same_key`. S5's owner writer must refuse `different` on a native key with the informational outcome.

## Recovery and migration boundary

Documentation only. No code, schema, flag, Task, backfill or production write follows from this record. Accepted status would authorize S2b and the revised S3 scope under ADR 0236's delivery rules; O1, O2 and later operations keep their own owner approval.

## Evidence

- **Direction:** [owner entry on AIR-754, 2026-12-05](https://trello.com/c/iDNPq83Z#comment-6b13e181b5f29fbd2a4f7deb).
- **Code read:** `src/canonical-person-membership.js`, `src/canonical-person-adapters.js`, `src/domain/canonical-person.js`, `migrations/0058_canonical_person.sql`, `tests/canonical-person-membership.mjs`.
- **Dated verification:** [AIR-44](../evidence/film-person/air-44-canonical-person-2026-10-30.md), 2026-10-30, aggregates only.
- **Uncertainty:** live data was not re-read; the "at most two records per native key" claim rests on the record-id roles in code and on AIR-44, and is checked by the O2 preflight query. The exact provenance values that mark a row native are fixed by S2b.

## Follow-ups

S2b and the revised [AIR-754](https://trello.com/c/iDNPq83Z) scope; wording of S4 and S5 collision and owner-writer acceptance; ADR 0236 gets an `Amended by` line only when this record is Accepted.
