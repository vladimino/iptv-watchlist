# ADR 0258: The Letterboxd baseline CLI and its HTTP API retire; Admin ZIP apply keeps the shared fact commit

**Status:** Proposed  
**Original decision date:** not yet decided  
**Recorded at:** 2026-12-15  
**Approval source:** not documented (direction only: the Product Owner supported variant C on AIR-910 on 2026-12-15; that support is not this record's acceptance)  
**Related work:** [AIR-910](https://trello.com/c/sLdjAMQB); revision of the same day on that card; [ADR 0053](0053-permanent-letterboxd-baseline-import-route.md); [ADR 0068](0068-letterboxd-archive-confirmed-apply.md); [ADR 0192](0192-retire-view-index-selector-and-raw-object.md); [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md); [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md); [ADR 0255](0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md); [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md)  
**Supersedes:** ADR 0053 decisions 1 and 4 insofar as they keep `/api/letterboxd/baseline/validate` and `/commit`, and the CLI that calls them, as a permanent maintenance route. The retirement of `LETTERBOXD_BASELINE_IMPORT` (decision 2) and of `LETTERBOXD_FACTS` (decision 3, already superseded in part by ADR 0055) stays historical. ADR 0192 already retired `/rollback` and `/unlink`  
**Superseded by:** None

## Context

ADR 0053 kept the baseline import HTTP route as permanent owner-only maintenance after the first production import, so a later export or a rollback would not need new code. ADR 0068 then gave the owner a browser apply that uploads the ZIP twice and calls the same fact commit. ADR 0192 removed rollback and unlink; a mistaken identity is repaired forward. ADR 0241 decision 4 (slice S6) forbids a new inferred pair from becoming a Film or a Ratings link until the original Letterboxd code is verified. ADR 0255 restores a trusted claim only for one pinned historical cohort and says the rule is not available to a new import. ADR 0256 keeps that live rule.

The 2026-12-15 revision on AIR-910, read against `main` `695e9fa5`, found one live writer of those forbidden effects: `POST /api/letterboxd/baseline/commit` (`src/worker.js` to `LetterboxdFacts.handleBaselineRequest` to `commitBaselineChunk`). The CLI `scripts/letterboxd-baseline-import.mjs` is the planner that still emits `identity: "inferred"` and, for a TMDB movie absent from the catalog, `admit`. The owner supported retiring that CLI and that HTTP API (variant C) and keeping the Admin ZIP import. This record is that proposal. It does not delete code.

## Decision

1. **Retire the CLI remote steps and the HTTP API.** After this record is Accepted, a later implementation PR removes `validate` and `commit` in `scripts/letterboxd-baseline-import.mjs` and the Worker prefix `/api/letterboxd/baseline/`. Those paths answer as absent (the existing 404 for an unknown action is enough for the prefix once the handler is gone). No flag, Access change or scheduled task is added. `plan`, `--include-inferred` and `--tmdb-results` go with the CLI: they exist to feed that API, including the title/year admission ADR 0241 decision 4 no longer allows for a new pair.
2. **Keep the shared fact commit for Admin.** `commitBaselineChunk` stays the writer ADR 0068 already uses. Admin archive apply (`src/admin/letterboxd-archive-apply.js`) calls it only with items from `baselineItem`, which carries `lid`, `tmdb`, `facts` and `effectiveOn` and drops `identity` and `admit`. The preview admits a film to that chunk only when `match.status === 'accepted'` (`src/admin/letterboxd-archive.js`). Rated candidates stay on `registerCandidates` and `identityStep`, which admit through `admitVerifiedFilm` with kind `lid` after a page check. Those paths are not removed by this record.
3. **Inferred branches A–C leave with the HTTP API.** They are reachable only through `handleBaselineRequest` (tests call that function directly). Branch A: `identity: "inferred"` without `admit` runs `linkEffects` before any admission and writes the inferred mark and the Ratings link. Branch B: `admit` at admission route `d1` runs `beforeCanonical` then `admitInferredAtD1` (`kind: inferred_import`, evidence `restricts` / `title_year_search`); a refusal after the link keeps the link (`refused_after_link`). Branch C: the same request when the route is not `d1` writes the R2 receipt in `admitInferredFilm`. Removing the HTTP entry removes all three. The implementation PR then deletes only the helpers that no remaining caller uses (`admitInferredAtD1`, `admitInferredFilm`, `withdrawInferredAdmission`, `replayInferredAdmissionsD1`, and the `beforeCanonical` argument). It does not delete `commitBaselineChunk`, observation merge, receipts of accepted chunks, or the Letterboxd-first page check.
4. **Already written data stays.** Historical receipts, intents, inferred marks, Ratings links and the ADR 0255 cohort are not rewritten, withdrawn or reprocessed. An unfinished CLI chunk (intent without receipt, or a `validate.json` / `commit.json` that stopped mid-plan) is not resumed after the route is gone. There is no rollback route to undo a partial chunk (ADR 0192). A later correction is a separate forward operation under its own authorization. Personal import (`src/personal-control.js`) may still store `identity_kind = inferred` on a planned row; it does not call this route, and this record does not change that store.
5. **Deletion prerequisite, not a reason to keep the route.** `scripts/letterboxd-display-exclusion.mjs` imports `loadVerifiedPlan` and `planItem` from the CLI file. The deletion PR moves those two offline helpers, or an equivalent reader of an already written plan, before deleting the file. It does not keep `remote`, the HTTP handler, `--include-inferred` or `--tmdb-results`. Whether the owner still builds a new Finds exclusion list from a fresh plan cannot be proved from the repository; the script's dependency is real in code.
6. **S6 acceptance is the deletion, not this record.** This proposal does not close AIR-910. Closure needs the implementation PR, independent review, exact-HEAD CI, deploy, and an offline check that `validate`/`commit` are gone, that Admin preview, confirm, apply, replay and interrupt recovery still work for accepted films, and that no remaining path mints a Film or a link from a title/year guess or leaves a link when the canonical commit refuses.

Not decided here: any production import, provider call, migration, data repair, Access change, flag or Task. Acceptance of this record authorizes only the later deletion PR described above. It does not authorize running the CLI or the HTTP API once more.

## Alternatives considered

- **Variant A, keep the route and refuse inferred items inside `commitBaselineChunk`.** The owner did not take this. The route would remain a second import client beside Admin, and branches A–C would need a new fence inside the shared writer.
- **Variant B, point the CLI at Admin apply.** Not taken. Admin already uploads the ZIP under the session; a second client adds no fact the accepted match does not already carry.
- **Delete the route in this change.** Rejected for this PR: the owner asked for the proposal and the consumer proof first, with no code deletion until the ADR is accepted.

## Consequences

- One owner-only writer of unverified inferred links and inferred Film receipts disappears with the route. Admin ZIP apply and rated page-check admission stay.
- Operators lose CLI `plan` / `validate` / `commit`, service-token calls, and chunk resume. The runbook stays in force until the deletion PR, then it is retired or reduced to a pointer at Admin apply.
- `letterboxd-display-exclusion.mjs` must be detached from the CLI module in that same deletion, or the Finds exclusion builder fails to load.
- Stored partial CLI work cannot be completed or rolled back by this route after deletion.

## Recovery and migration boundary

Code revert before deletion restores nothing, because nothing was removed. Code revert after deletion restores the route and the CLI; it does not undo facts, links, receipts or Films already written, and it does not resume an abandoned chunk by itself. No binding is removed by this record. The repository does not show whether a production intent is open; that is outside this proposal and is not a reason to call production.

## Evidence

- **Original decision:** direction C on [AIR-910](https://trello.com/c/sLdjAMQB), 2026-12-15. Not an acceptance of this ADR.
- **Implementation:** none in this proposal. Current entry points named above, on `main` `695e9fa5`.
- **Dated verification:** [consumer census](../evidence/architecture/air-910-baseline-route-consumers-2026-12-15.md).
- **Uncertainty:** no production read of open intents, receipts or recent calls to `/api/letterboxd/baseline/`. Whether a private plan directory is still an input to a manual Finds exclusion build is not in the repository.

## Follow-ups

The deletion PR on AIR-910 after acceptance. AIR-912 keeps its own prerequisites. AIR-930 is not reopened.
