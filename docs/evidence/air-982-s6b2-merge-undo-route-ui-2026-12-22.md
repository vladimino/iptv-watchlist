# AIR-982 S6b-2: owner merge and undo route and UI (offline, rendered QA)

[AIR-982](https://trello.com/c/vgbkePXK) · 22 December 2026 · L0, offline. No production read or write, no flag, no schema apply, no migration, no Task, no deploy as activation. ADR 0270 decision 7. ADR text unchanged.

**Correction (22 December 2026):** "no deploy as activation" must not be read as "not deployed". The merge of this slice to `main` deployed it (`wrangler deploy`, no schema or flag change). See the [deployment record](air-982-closeout-2026-12-22.md#deployment-what-is-live).

## Delivered

- Route: the gate `person_owner_action_not_open` of S6b-1 is removed. `ownerPreview` and `ownerConfirm` accept `merge` and `undo`; new read-only `ownerLedger`. Orchestration in `src/canonical-person-owner-merge.js` (`confirmMergeCommand`, `confirmUndoCommand`, `readMergeLedger`); the route adds typed `blockers`, `conflict`, `progress` and four statuses to its table (`undo_not_exact`, `person_decision_consumed`, `person_merge_id_reused`, `person_merge_unproven`; `person_split_unproven` was already mapped).
- Merge = evidence links, registered decision with the preview digest, `mergePersons({ownerDecision})`. Undo = revoke, register, `splitPerson` with `reverts`. Preview is a pure read; confirm is digest-bound, exact version, idempotent by command id; explicit confirm button in the UI.
- Partial failures: evidence written but merge refused (deterministic: the evidence this call wrote is removed and the decision revoked, progress reported; transient: evidence kept, retry resumes), revoke done but revert refused (merge stays in force, retry resumes). The merge digest is evidence-state invariant like the undo digest, so a retry with the ORIGINAL digest works.
- UI: `src/admin/person-merge-view.js` and `person-merge-client.js`; the Person card block, the «Выбрать для слияния» button in the search results (in-memory pick), partner revision read through the detail route, ledger undo, the 12 `undo_not_exact` blockers as typed Russian texts, typed refusals, unit-bound numbers, retry of the same confirmation. Every server value is escaped.

## Tests

- `tests/admin-person-merge-route.mjs`: lossless merge then undo THROUGH THE ROUTE (with and without the search index) asserting the same tables as the writer-level fixture; gates; typed refusals; partial failures a to f.
- `tests/admin-person-merge-page.mjs`: card, pick, preview, explicit confirm, applied, refusals, blockers, retry of the same confirmation, escaping.
- `tests/admin-person-merge-mutation.mjs`: 52 one-rule mutants (orchestration, route, client, view, card), all killed.

## Rendered QA (Chromium, 1280 and 390 px)

Real stylesheet, client, view and controller over the real route and writers on scratch SQLite, served by a throwaway harness outside the repository. Screenshots are not committed. Both viewports: search results with the pick button (aria-pressed), card idle, merge preview (effects listed), merge applied with the card re-read and one ledger entry, undo preview, undo applied (ledger empty), partner unavailable, stale refusal (no retry button), scope off, `undo_not_exact` with its blocker text. Result at both widths: no horizontal overflow, every visible control at least 44 px high, no page script errors (only the expected 409 refusals in the console).

## Deviations and open points

1. The copy of the block is Russian, informal «ты», like the rest of the card (owner decision at review; the first version was English).
2. Search by name still needs the built search index; without it the partner is picked by id (the pick button appears on id and key results).
3. The ledger lists live merges only, newest first, at most 20.
4. A storage error inside the fenced batch leaves the outcome unknown; the retry answers `unknown` and never writes twice.
5. Option A limits stay documented: multi-loser redirect chains are refused `redirect_not_derivable`.
6. No screenshots in the repository.

## Review round (PR review at ec31a97)

- Rollback (M1): a deterministic refusal revokes the registered decision, so the same input is now a FRESH attempt: the command id carries an attempt suffix (`oc-<hash>.r<n>`, n = number of revoked decisions under the base id). Preview then confirm succeeds again after a rollback; the digest of the rolled-back attempt confirms nothing (`person_preview_digest_mismatch`).
- Foreign evidence (M2): the merge preview lists and the digest binds the live `same` links incident to the member records that are not this decision's own (`effects.foreignSame`), so a link added after the preview refuses the confirmation.
- Tests and mutants (M3): the digest binds moved key rows (a moved-key-row change refuses); a held catalogue marker (`film_person_held`) keeps the evidence; a registered-but-unapplied merge or undo decision is applied or unknown on retry, never `replayed`; the registered digest is compared after the fresh preview; the ledger is gated and its path Person validated; two tabs (the other tab's evidence is never revoked). 52 mutants in the S6b-2 file, 61 in the S6b-1 file (mutant 'the merge digest binds nothing' rewritten for the new digest code), S6a file run too.
- Not mutant-covered, stated honestly: (a) `progress.evidenceWritten` forced true is **not** equivalent, and no test kills it. The owner-review generation fence only covers the window between the evidence batch's own read and its write (the two-tab test asserts that window: the batch is refused). A concurrent write of the same decision's links that lands EARLIER, between this call's own preview and the evidence batch's read, is not refused: the batch answers `already: true` while the preview had seen no stored evidence (`hadEvidence` false), so the real expression `evidence.already === false || hadEvidence` is false, and the mutant (forced true) would let a later deterministic refusal revoke links this call did not write. Effect if it ever happened: fail safe (the merge did not apply, the links of a decision that has no applied merge are removed, the retry re-writes them) and narrow (needs a second tab confirming the very same command in that window); it is a known, untested corner, not an equivalent mutant; (b) the `mergeDecisionId === null` branch (undo of a non-owner merge) is not reachable in the route fixture: a non-owner merge needs proof evidence the fixture does not carry and the ledger is immutable by trigger; (c) a claims-only digest drop is not separable from the moved key rows in the fixture, so the mutant drops moved records, key rows and claims together.
- Why the S6b-1 mutation file was not seen failing in CI: it is classified `non-functional`/`mutation`, and mutant-kill files run in the nightly non-functional workflow, not in the PR shards. It broke when the merge digest code changed in this PR; it is fixed and was run in full, together with the S6a and S6b-2 mutation files, before this push.
- Copy: the whole block is Russian («ты»); the rendered QA was repeated at 1280 and 390 with the longer text.
