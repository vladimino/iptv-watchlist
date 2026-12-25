# ADR 0306: The owner's manual choice of a film may cross a year mismatch

**Status:** Accepted  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** not documented (owner answer «Да, разрешить» in the coordinating session, 2026-12-25; the pull request of this record is the place to confirm it)  
**Related work:** the pull request that adds this file  
**Supersedes:** None (amends the year rule of the owner identity correction, [ADR 0080](0080-discovery-identity-correction.md))  
**Superseded by:** None

## Context

An owner assign refused a catalogue Film whose release year differs from the observation's year by more than one (`year_conflict`). The programme feed sometimes states a wrong year, so those observations could not be resolved by anyone: the machine must not accept them and the owner was refused.

## Decision

On one observation, chosen by the owner by TMDB movie id on the admin page, the year difference does not refuse the assign. The browser route `identity-confirm` accepts `yearOverride: true`; the stored command and `ownerIdentity.yearOverride` record it only when the years really differ by more than one.

Unchanged: every automated path (resolver, scorer, revalidation, admissions, [ADR 0304](0304-search-tmdb-when-no-catalogue-year-is-compatible.md)), the MCP action and the group assign keep the year rule. All other refusals stay: a Film outside the catalogue, an unknown year on either side without a confirmed id, several same-title candidates, a television id and conflicting identity.

The same pull request adds the «Застряло» list at `/admin/limb`: a read of one primary-key window of 1,500 active observations per request (bounded, [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) ceiling), no stored projection and no total. The earlier queues and per-record recovery move to `/admin/limb/all`. The identity write now reads the two admission rows of the chosen id by primary key instead of the whole catalogue.

## Alternatives considered

Keeping the refusal and leaving such observations unresolved (the previous behaviour).

## Consequences

A mistaken manual choice can attach a programme title to a film of another year. It is undone by the existing revoke ([ADR 0178](0178-identity-correction-revoke-event-contract.md)). Drift revalidation already skips owner decisions, so the choice is not re-judged by a machine.

## Recovery and migration boundary

No migration and no data change on deploy. Reverting the code keeps stored assignments; they are removed by revoke.

## Evidence

- **Original decision:** not documented outside the coordinating session
- **Implementation:** the pull request that adds this file
- **Dated verification:** not recorded
- **Uncertainty:** how many observations the year override resolves

## Follow-ups

Adding a Film the catalogue does not hold ships only together with its full removal.
