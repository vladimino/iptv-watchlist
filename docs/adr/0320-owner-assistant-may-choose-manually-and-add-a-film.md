# ADR 0320: The owner's assistant may make a manual choice and add a missing film from `/mcp/site`

**Status:** Accepted  
**Original decision date:** 2026-12-29  
**Recorded at:** 2026-12-29  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2514#issuecomment-8203041433  
**Related work:** [AIR-1276](https://trello.com/c/dYDnb44s)  
**Supersedes:** None (amends in part [ADR 0306](0306-owner-manual-choice-may-cross-a-year-mismatch.md) and [ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md): their rule that the MCP action keeps its refusals and adds nothing)  
**Superseded by:** None (decision 2 amended in part by [ADR 0326](0326-one-confirmation-may-answer-a-packet-of-limb-records.md))

## Context

The «Лимб» queue holds more than a thousand records, and answering them one click at a time does not scale. The owner wants the assistant on `/mcp/site` to read the same queue and choices as the page, propose answers and write the approved ones. ADR 0306 and ADR 0313 reserved the manual choice and the film adding for the browser routes, so without a new decision the assistant cannot answer the records that need them.

## Decision

1. `admin_execute` action `discovery_identity_correct` takes two optional arguments at confirm: `manualChoice: true` (the ADR 0306 choice) and `addFilm: true` (the ADR 0313 adding). Each applies only when the call states it; without them the answers stay as before.
2. One confirmation is still one record and one movie. There is no bulk writer, queue, table or migration. A packet of answers is the client's list, each entry confirmed, run and read back on its own.
3. Every other rule of both records is unchanged: the refusals, the order at execute, the lease, the decision-hash comparison, idempotency, revoke and the removal of an added film. The group assign and every automated path keep their rules.
4. The browser's «Не фильм» ([ADR 0312](0312-owner-marks-a-stuck-record-as-not-a-film.md)) and the second half of undo are published as actions over the same writers, and `limb_read` publishes the page's reads. These follow [ADR 0293](0293-three-mcp-publications-and-target-tool-contract.md) and need no amendment.

## Alternatives considered

- **Manual choice only:** adding a film would still need a click in the browser.
- **Keep both browser-only:** the disputed and missing-film records, the bulk of the manual work, stay one click at a time.

## Consequences

A confirmation is not proof that a human approved. A mistaken or injected call can now attach a title to the wrong film or add a film. The limits are the owner's approval of the list, the client's tool approval, one record per confirmation, and revoke and removal. Each confirm and execute that adds a film reads TMDB once. If an executed «Не фильм» or removal loses the mark that it ran (a failed write after the change) and the owner reverses it, repeating the confirmation within its ten minutes applies it again.

## Recovery and migration boundary

No migration and no data change on deploy. Reverting the code keeps stored answers and added films; they are undone by revoke and removal. This record authorizes no production answer.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2514#issuecomment-8203041433
- **Implementation:** the pull request that adds this file; `tests/limb-add-film.mjs`
- **Dated verification:** not recorded
- **Uncertainty:** how a connected client presents tool approval for a list of answers
