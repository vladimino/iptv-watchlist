# AIR-982 S6b-1: owner merge and exact undo, writer level (offline, dark)

[AIR-982](https://trello.com/c/vgbkePXK) · 22 December 2026 · L0, offline. No production read or write, no flag, no schema apply, no migration, no Task, no deploy as activation. ADR 0270 slice S6b-1 (decision 7: the two-step merge and the two-step undo). ADR 0270 and ADR 0236 are unchanged. S6b-2 (the Admin route orchestration, the UI, rendered QA and the Admin-path lossless fixture) is a separate slice: this one has no route and no UI.

**Correction (22 December 2026):** "no deploy as activation" must not be read as "not deployed". The merge of this slice to `main` deployed it (`wrangler deploy`, no schema or flag change). See the [deployment record](air-982-closeout-2026-12-22.md#deployment-what-is-live).

## Delivered

| Piece | Where |
| --- | --- |
| Decision shapes: `merge` (survivor, listed Persons, one pinned revision per Person), undo (`detach` with `reverts` and the restored ids' pinned revisions), the `revoked` marker | `src/canonical-person-owner.js` |
| Owner `same` evidence writer and its revoke (idempotent, removes only the links tagged `owner_merge:<decision id>`, marks the decision `revoked`) | `src/owner-review-d1.js` |
| `mergePersons({ownerDecision})`: ids, revisions and survivor come from the decision; the read half is `readMergePlan` (also exported as read-only `previewMerge`) | `src/canonical-person-membership.js` |
| `splitPerson` with an owner decision that carries `reverts`: the id-restoring revert batch (`revertMerge`), planned by `readRevertPlan` (read-only `previewRevert`) | `src/canonical-person-membership.js` |
| Registration checks `checkMerge` / `checkUndo` | `src/canonical-person-owner-registration.js` |
| Dispatch of `merge` and the undo `detach` | `src/canonical-person-owner-commands.js` |
| Pure no-write previews (`previewMergeCommand`, `previewUndoCommand`), contract `person-owner-preview/1`, merge unit bound | `src/canonical-person-owner-merge.js`, reached through `previewOwnerCommand` |
| Real-writer fixture and ordered flows | `tests/support/person-merge-fixture.mjs` |

The Admin route does not open merge or undo: `POST …/name-review` refuses `merge` and `undo` (preview and confirm) with a typed `409 person_owner_action_not_open` before they reach the preview, until S6b-2 opens them; the route status table already maps `undo_not_exact` and `person_owner_unit_bound` (409) so S6b-2 inherits the right status. Nothing else here is reachable from a route: the previews and the writers are library functions, the Person Enrichment scope gate, the owner-review authority and the receipts' guards are untouched.

## The two steps

Merge: (1) the owner `same` evidence is stored through the owner-review writer (`recordOwnerSameLinks`, links from the survivor's carrier record to each retired Person's carrier, tagged with the decision id); (2) the decision is registered (`checkMerge` judges the STORED evidence exactly, proposing none) and `mergePersons({ownerDecision})` applies it as one fenced batch with ledger row `owner:<decision id>`.

Undo: (1) the decision's links are revoked (`revokeOwnerDecision`, idempotent); (2) the undo decision is registered (`checkUndo` runs `previewRevert`; the recorded `recordIds` must equal the ledger members; the pinned revisions must equal the current ones; a surviving `same` link ACROSS restore groups is `person_owner_decision_conflict`, not exempted); (3) `splitPerson` with `reverts` restores the original ids.

Both exact-version checks are inside the fenced batch: the survivor revision, every restored id's pinned revision, the owner-review snapshot pins, and the ledger fences below.

## What `undo_not_exact` covers (the complete refusal set)

The undo is refused, with the full list of blockers in `error.details.blockers`, and nothing is written, when ANY of these holds:

| Blocker | Meaning |
| --- | --- |
| `merge_missing` | no ledger row with that id |
| `not_a_merge` | the row is a split, not a merge |
| `already_reverted` | the merge already has `reverted_by` |
| `survivor_mismatch` | the named Person is not the merge's survivor |
| `survivor_redirected` | the survivor was itself merged into another Person later |
| `member_moved` | a record of the merge is no longer held by the survivor |
| `later_operation` | a ledger descendant exists (`parent_merge_id`), or the survivor's newest ledger row is not this merge |
| `restored_id_state` | a restored id is missing, holds a record, or no longer redirects to the survivor |
| `fact_spans_groups` | a stored Person-level fact (`person_localization_source` scope array) names records of more than one restore group |
| `redirect_not_derivable` | a redirect to the survivor that the merge did not create cannot be traced to exactly one earlier merge by the `parent_merge_id` chain (reason `absent`, `ambiguous` or `survivor_outside_set`) |
| `separate_differs` | the decision's `separate` set differs from the ledger member set (writer re-proof) |
| `restore_set_differs` | the decision's pinned restored ids differ from the ledger's (writer re-proof) |

Outside `undo_not_exact`: a stale pinned revision is `person_owner_decision_stale`; a foreign or surviving cross-group `same` link is `person_owner_decision_conflict`; a revoked decision authorizes nothing (`person_owner_decision_unproven`).

## Known limit, chosen: Option A (documented over-refusal, no schema)

Redirect rule 3 derives, from the ledger alone, which redirect each pre-existing `C -> survivor` goes back to. It follows the single `parent_merge_id` chain. `latestMerge` records ONE parent for a merge over several listed Persons, so a multi-loser merge whose losers were each the survivor of a DIFFERENT earlier merge cannot be restored from the chain: it refuses `redirect_not_derivable`, fail closed, even though a restore may be possible in principle. The refusal is safe (nothing is written) and is covered by a test. The later option, if the owner wants those restores, is a ledger child table of the merge's parents (a numbered migration at that time); this slice adds no schema and no migration.

Two choices where the code is stricter or slightly more permissive than the ADR text, both derived from stored data and both tested:

- A redirect that already pointed at the survivor because the survivor won the EARLIER merge is kept (derived, exact); the ADR text would call it "absent".
- ANY spanning scoped Person fact refuses, not only one written after the merge.

## Unit bound

`previewMergeCommand` measures the composed search-unit statements of the merge (the survivor plus the retired Persons) against 890 statements / 900 000 bytes and refuses typed `person_owner_unit_bound` before any write; inert while the staged index tables are absent. The cap of 19 listed Persons mirrors `MERGE_PERSON_CAP` (a test asserts equality). The writers themselves do not refuse above the reference (the typed bound belongs to the preview, as in S6a); a test confirms it.

## Tests

- `tests/canonical-person-owner-merge.mjs` (12 sections): decision shapes; the previews write nothing (SELECT only, table hash identical, digest binds input, stale refuses); merge end to end; lossless merge then undo over the real writers (all record-level tables, redirects, claims, search units and the reader outputs equal the pre-merge state; search units equal the unit rebuilt by the production builder); post-merge record-level writes travel with their record; replay and idempotency; the `undo_not_exact` refusal set; redirect-chain restore and the multi-loser over-refusal; a three-Person merge undone as one unit; partial failures (evidence written but merge refused, revoke done but revert refused); interleaved movers inside the fenced batch (merge, undo, and a REAL `mergePersons` mover against the S6a name-write holder fence, for `prefer` and `add_alias` on the survivor and the retired Person); the unit bound.
- `tests/canonical-person-owner-merge-mutation.mjs`: 61 one-rule mutants over the membership, owner, owner-review, registration, commands and preview modules, all killed. A resolve hook makes the mutant the module every importer uses. Mutated rules include: the previews write, the digest binds nothing, a stale revision accepted, the unit bound never measured, a revoked decision authorizes, the revoke marker dropped, the revoke not idempotent, every `undo_not_exact` blocker, the missing undo fences, the missing redirect restore, the claims, the search units.
- Equivalent mutants removed from the list, with the reason: the survivor revision entity of the revert batch (the same interleaving is refused by the owner guards, code `film_person_precondition`); the replay commit of an applied merge (ledger rows are immutable, nothing can change under it); the snapshot read at plan time (the batch pins the owner snapshot separately). The individual ledger-state assertions of the revert batch overlap with each other and with the parent guard and the identity fence, so the whole LAYER is mutated (two mutants) and killed.

## Review follow-ups (same PR)

- `recordOwnerSameLinks` answers a typed `{ok:false, reason:'overlay_invalid'}` for a self-link, a non-`person:` id or a malformed entry (it used to answer `already`), and writes none of the pairs.
- The undo preview digest is invariant under the undo's own revoke: the mutable owner-review state (links still present, the `revoked` flag) is displayed but bound only as the decision id, so a retry after "revoke done, revert refused" confirms with the original digest. Real foreign changes still refuse (a foreign `same` link is `person_owner_decision_conflict`; every restored revision is pinned).
- Added tests and mutants: the revoke filter is the exact `owner_merge:<id>`, the writer dedupe needs the decision tag (legacy untagged link on the same pair), rule 3 `survivor_outside_set`, and three more interleaved movers for the undo (a record added to the survivor, an authority flip, a spanning-fact scope content change with equal count). The read-level checks `held !== 0` and `newest !== reverts` run before the batch, so an interleave is refused by the batch fences (`film_person_precondition`); the typed `undo_not_exact` for them is asserted by the refusal-set section.

## Deviations and notes

- The decision `merge` carries `survivorId` and `revisions`; the writer refuses a survivor that the evidence does not derive (`film_person_precondition`), the registration refuses it as `person_owner_decision_state`.
- A link between records inside ONE restore group (an earlier merge's evidence inside a moved group) separates nothing and does not conflict with an undo; only links across groups do.
- `previewOwnerCommand` dispatches `merge` and `undo` before the S6a normalizer; the five S6a actions are unchanged. This adds an ESM import cycle between the preview and the merge module, used lazily.
- No Trello write, no production action.
