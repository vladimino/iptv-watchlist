<!-- Replace the placeholder link with the real card; CI does not validate it, review does. For the exceptional owner-approved delivery without a card write `Trello: none — <reason>`. -->
Trello: [AIR-NNN — card title](https://trello.com/c/XXXXXXXX). Prerequisites: <!-- linked cards and their Done state, or "none" -->

## What

<!-- The bounded change in the card's own terms: modules, functions, routes, data, docs. Say what is explicitly out of scope. -->

## Tests

<!-- For code PRs list focused local checks, applicable build, actual outcomes, exact tested SHA and checks not run. Repeat affected checks after edits. Full local suites are optional; required exact-head GitHub core CI and independent review gate merge. Local hooks are not evidence; reviewers must inspect actual results. For UI or Mermaid work, give written Visual QA for desktop and mobile; no screenshots in git. -->

## Production impact

<!-- None / which runtime path, R2 or D1 object, Access rule, flag or Scheduled Task changes, and how to roll back. A code deploy never authorizes a live data write, flag change or scheduled run. -->

## Documentation governance

<!-- Required by docs/process/documentation-governance.md and checked by scripts/check-documentation-governance.mjs in the "Test and build" job. Keep the three lines below as standalone lines with exactly these labels; the check fails while they are empty, and editing this description re-runs it (the workflow listens to the `edited` event).
- Documentation impact: the affected docs paths (reference, runbook, ADR, diagram, evidence, README), or `none - <concrete reason>`.
- Architecture impact: `changed` (then the diff must add a new docs/adr/NNNN-*.md, touch a docs/architecture/*.md diagram and a docs/reference/*.md contract) or `none - <reason>`.
- Presentation changes never need an ADR: see "What an ADR records" in docs/process/documentation-governance.md.
- Research evidence: `yes` (then the diff must change a docs/evidence/ file) or `no`.
A change that mentions a registered feature flag in src/ or wrangler.jsonc must also update docs/reference/feature-flags.md. -->

Documentation impact:
Architecture impact:
Research evidence:

<!-- For PRs adding or modifying a numbered ADR or its register row: link the Product Owner's explicit decision on the ADR number and chosen option, and make both ADR and register say Accepted or Rejected before merge. Proposed ADR PRs remain open. For unrelated PRs write `none - no ADR affected`. A Rejected ADR may be archived only in a docs-only PR without rejected implementation. The policy is mandatory but is not yet CI-enforced. A PR whose only ADR edits delete purely presentation clauses writes `none - presentation clauses removed` (see "What an ADR records" in docs/process/documentation-governance.md). -->
ADR owner decision:
