# ADR 0306: The owner's manual choice of a film ignores the year and same-title refusals

**Status:** Accepted  
**Original decision date:** 2026-12-26  
**Recorded at:** 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2324#issuecomment-8079970749 (year mismatch and several identical candidates); https://github.com/vladimino/iptv-watchlist/pull/2324#issuecomment-8080311094 (no year on the observation or the Film)  
**Related work:** the pull request that adds this file  
**Supersedes:** None (amends the year rule of the owner identity correction, [ADR 0080](0080-discovery-identity-correction.md))  
**Superseded by:** None

**Amended by ADR 0313:** Amended in part by [ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md) (Accepted 2026-12-26; accepted design only, the runtime described here is unchanged until its cards deliver it): for one owner assign from the browser, a movie outside the catalogue is added instead of being refused. The original decision remains historical and binding for every other path.

**Amended 2026-12-28 (Accepted 2026-12-28):** the earlier queues and per-record recovery at `/admin/limb/all` and the owner page `/admin/identity/revoke` are removed, and both addresses redirect to `/admin/limb`. Past owner assignments are listed there and revoked by the existing revoke routes; the list is one bounded read of D1 that starts from the owner actions in `discovery_intent`, with no stored projection and no migration. The server routes and MCP actions of the removed pages stay. Reconsideration, rejecting an id, replacing a saved answer, policy exclusion and prediction recovery have no browser control. Approval source: https://github.com/vladimino/iptv-watchlist/pull/2470#issuecomment-8149895509 (removing the «Все очереди» page and the «Мои ответы» list; the consequences for other browser controls are stated here, not quoted from that decision).

**Amendment 2026-12-28, a wrong match is corrected from the Film page (Accepted 2026-12-28):** the Film page names the Discovery records behind the showings it serves, from the rows it already reads, and offers «Не тот фильм» for them. It opens `/admin/limb` for one record, where the owner replaces the Film (the assign above), only rejects it, or rejects it and marks the record as not a film ([ADR 0312](0312-owner-marks-a-stuck-record-as-not-a-film.md)). The answer is for every showing of the record's title and year. These are existing server routes with their rules unchanged; this supersedes the statement of the previous amendment that rejecting an id and replacing a saved answer have no browser control. Undo after a replacement revokes the new answer and does not restore the old link, so it is named «Отвязать». A Film left without showings stays in the catalogue until the owner removes it ([ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)). So that the wrong Film does not return, an owner assign over another verified Film keeps the replaced id rejected (a revoke of the new answer does not lift it), and an owner write also deletes, from the carry-over run of [ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md), the record's rows that name another Film. Showings attached by title alone have no record and no control. Approval source: https://github.com/vladimino/iptv-watchlist/pull/2475#issuecomment-8152311032.

**Amendment 2026-12-28, one answer for every record of the page (Accepted 2026-12-28):** when the Film page names several records, the owner is not asked which title: the page opens at once on the first and names all of them above the choice, and replace, «Только отвязать», «Не фильм» and «Отвязать» apply to each. This supersedes «for one record» in the amendment above. They are the same single-record routes, one record after another, not the group assign of [ADR 0181](0181-owner-confirmed-group-assign-of-selected-observations.md), whose refusals would reject a correction. A record that fails is named as not corrected; an unknown outcome or a programme hold stops the run. Detach refuses only the Film the page shows. Approval source: https://github.com/vladimino/iptv-watchlist/pull/2482#issuecomment-8155069282.

**Amended by ADR 0320:** [ADR 0320](0320-owner-assistant-may-choose-manually-and-add-a-film.md) lets `/mcp/site` make this choice and add a film when the call asks for it; the statements below that the MCP action keeps its rules or adds nothing are historical.

## Context

An owner assign refused a Film when the release year differed by more than one (`year_conflict`), when the observation or the Film had no year (`year_unknown`, `film_year_unknown`) and when the decision was ambiguous between several candidates (`ambiguous_needs_stronger`, `identity_ambiguous`). The programme feed often states no year or a wrong one, and several same-title works are exactly what a person can tell apart, so those observations could not be resolved by anyone.

## Decision

On one observation, chosen by the owner by TMDB movie id on the admin page, none of these refusals stops the assign. The browser route `identity-confirm` accepts `manualChoice: true`; the stored command and `ownerIdentity.manualChoice` record it only when a refusal was actually lifted.

Unchanged: every automated path (resolver, scorer, revalidation, admissions, [ADR 0304](0304-search-tmdb-when-no-catalogue-year-is-compatible.md)), the MCP action and the group assign keep their rules. All other refusals stay: a Film outside the catalogue, a television id, conflicting or inconsistent identity, an already current assignment.

The same pull request adds the «Застряло» list at `/admin/limb`: a read of one primary-key window of 1,500 active observations per request (bounded, [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) ceiling), no stored projection and no total. The earlier queues and per-record recovery move to `/admin/limb/all`. The identity write now reads the two admission rows of the chosen id by primary key instead of the whole catalogue.

The move of the earlier queues to `/admin/limb/all` is superseded by the amendment of 2026-12-28 above.

## Alternatives considered

Keeping the refusals and leaving such observations unresolved (the previous behaviour).

## Consequences

A mistaken manual choice can attach a programme title to the wrong film of the same title. It is undone by the existing revoke ([ADR 0178](0178-identity-correction-revoke-event-contract.md)). Drift revalidation already skips owner decisions, so the choice is not re-judged by a machine.

## Recovery and migration boundary

No migration and no data change on deploy. Reverting the code keeps stored assignments; they are removed by revoke.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2324#issuecomment-8079970749 and https://github.com/vladimino/iptv-watchlist/pull/2324#issuecomment-8080311094
- **Implementation:** the pull request that adds this file
- **Dated verification:** not recorded
- **Uncertainty:** how many observations the manual choice resolves

## Follow-ups

Adding a Film the catalogue does not hold ships only together with its full removal ([ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md)).
