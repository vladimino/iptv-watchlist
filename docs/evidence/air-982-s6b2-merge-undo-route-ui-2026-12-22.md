# AIR-982 S6b-2: owner merge and undo route and UI (offline, rendered QA)

[AIR-982](https://trello.com/c/vgbkePXK) · 22 December 2026 · L0, offline. No production read or write, no flag, no schema apply, no migration, no Task, no deploy as activation. ADR 0270 decision 7. ADR text unchanged.

## Delivered

- Route: the gate `person_owner_action_not_open` of S6b-1 is removed. `ownerPreview` and `ownerConfirm` accept `merge` and `undo`; new read-only `ownerLedger`. Orchestration in `src/canonical-person-owner-merge.js` (`confirmMergeCommand`, `confirmUndoCommand`, `readMergeLedger`); the route adds typed `blockers`, `conflict`, `progress` and the five missing statuses.
- Merge = evidence links, registered decision with the preview digest, `mergePersons({ownerDecision})`. Undo = revoke, register, `splitPerson` with `reverts`. Preview is a pure read; confirm is digest-bound, exact version, idempotent by command id; explicit confirm button in the UI.
- Partial failures: evidence written but merge refused (deterministic: the evidence this call wrote is removed and the decision revoked, progress reported; transient: evidence kept, retry resumes), revoke done but revert refused (merge stays in force, retry resumes). The merge digest is evidence-state invariant like the undo digest, so a retry with the ORIGINAL digest works.
- UI: `src/admin/person-merge-view.js` and `person-merge-client.js`; the Person card block, the "Select for merge" button in the search results (in-memory pick), partner revision read through the detail route, ledger undo, the 12 `undo_not_exact` blockers as typed English texts, typed refusals, unit-bound numbers, retry of the same confirmation. Every server value is escaped.

## Tests

- `tests/admin-person-merge-route.mjs`: lossless merge then undo THROUGH THE ROUTE (with and without the search index) asserting the same tables as the writer-level fixture; gates; typed refusals; partial failures a to f.
- `tests/admin-person-merge-page.mjs`: card, pick, preview, explicit confirm, applied, refusals, blockers, retry of the same confirmation, escaping.
- `tests/admin-person-merge-mutation.mjs`: 41 one-rule mutants (orchestration, route, client, view, card), all killed.

## Rendered QA (Chromium, 1280 and 390 px)

Real stylesheet, client, view and controller over the real route and writers on scratch SQLite, served by a throwaway harness outside the repository. Screenshots are not committed. Both viewports: search results with the pick button (aria-pressed), card idle, merge preview (effects listed), merge applied with the card re-read and one ledger entry, undo preview, undo applied (ledger empty), partner unavailable, stale refusal (no retry button), scope off, `undo_not_exact` with its blocker text. Result at both widths: no horizontal overflow, every visible control at least 44 px high, no page script errors (only the expected 409 refusals in the console).

## Deviations and open points

1. The new copy is English (the brief asked for English UI copy); the rest of the Admin card is Russian, so the card is mixed-language until the owner decides.
2. Search by name still needs the built search index; without it the partner is picked by id (the pick button appears on id and key results).
3. The ledger lists live merges only, newest first, at most 20.
4. A storage error inside the fenced batch leaves the outcome unknown; the retry answers `unknown` and never writes twice.
5. Option A limits stay documented: multi-loser redirect chains are refused `redirect_not_derivable`.
6. No screenshots in the repository.
