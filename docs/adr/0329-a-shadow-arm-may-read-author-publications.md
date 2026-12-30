# ADR 0329: A named shadow run may read third-party author publications

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** [owner decision recorded on PR 2591](https://github.com/vladimino/iptv-watchlist/pull/2591#issuecomment-8224254193)  
**Related work:** [AIR-1282](https://trello.com/c/dof8QdSQ), [PR 2591](https://github.com/vladimino/iptv-watchlist/pull/2591)  
**Supersedes:** None (would amend [ADR 0318](0318-the-worker-computes-predictions-on-workers-ai.md) decisions 2 and 5 for this run only)  
**Superseded by:** None

## Context

[ADR 0318](0318-the-worker-computes-predictions-on-workers-ai.md) takes sources from Cloudflare Web Search and stores no raw search or review text. The owner's research directive for experiment E3a has an arm that reads up to three independent author publications per Film and asks for the facts, sources and model input of every arm as evidence. Reading a page is a new outbound request from the Worker to a host named by a search result, and puts that page's text into a model call.

## Decision

Only a named `shadow` run whose research arm is `D` may fetch publication pages:

- at most three page requests per Film, rejected pages included (up to three redirects each), so at most three publications; at most three Films per instance, and at most two searches per Film for arms `B`–`D` (arm `A` adds its one);
- https on the default port of a public host name, without credentials; every redirect is checked; time, size, request and text caps apply;
- the page text is untrusted data, used by one extraction call, and is neither stored nor returned; the access (`full`, `partial`, `snippet`), length and digest are recorded;
- the result of every research arm `A`–`D` returns what it sent to the model: the raw search excerpts, the Wikipedia article, the facts, and the prediction input with the Taste Profile and the owner's example ratings. All of it stays in the Workflow instance output for as long as the platform keeps it. Facts and observations derived from a publication may carry fragments of its text. Nothing is written to D1 or R2 but the spend.

`on` runs, ordinary `shadow` runs and arms `A`–`C` fetch no publication. Not decided: whether a computing run may ever read publications.

**Selected option:** arm `D` of a named shadow run reads up to three author publications per Film; no full text is stored; the short excerpts of arms `A`–`D` stay in the Workflow output.

## Alternatives considered

- **Search excerpts only (arms `A`–`C`).** No new outbound host; the directive's arm `D` cannot be measured.

## Consequences

- The Worker's trust boundary includes arbitrary public pages. Host names are checked, their DNS answers are not.
- The filter of public opinion is an English and Russian pattern list and lets most unfamiliar wordings through, so this run does not guarantee that the model input is free of reputation.
- A page may refuse, truncate or hide text behind a paywall; `full` is a heuristic.
- Excerpts in the Workflow output are a bounded exception to "raw search text is not stored".

## Recovery and migration boundary

Reverting the code removes the path; no stored data depends on it. A run still needs the owner's approval of its price and of the `shadow` variable. This ADR authorises no operation.

## Evidence

- **Original decision:** [owner decision recorded on PR 2591](https://github.com/vladimino/iptv-watchlist/pull/2591#issuecomment-8224254193)
- **Implementation:** [PR 2591](https://github.com/vladimino/iptv-watchlist/pull/2591)
- **Dated verification:** not recorded; offline tests only
- **Uncertainty:** whether the publications improve research or prediction (that is what E3a measures)

## Follow-ups

None yet.
