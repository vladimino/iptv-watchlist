# ADR 0337: An approved owner command is a source of TMDB movie admission

**Status:** Accepted  
**Original decision date:** 2027-01-01 (Europe/Madrid; accepted as written)  
**Recorded at:** 2027-01-01  
**Approval source:** [PR 2704 comment](https://github.com/vladimino/iptv-watchlist/pull/2704#issuecomment-8291576814)  
**Related work:** [AIR-1326](https://trello.com/c/PJHa49zI)  
**Supersedes:** None  
**Superseded by:** None

## Context

[ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) lets a verified, eligible TMDB movie admit a Film, and each producer binds that to its own proof: a Discovery admission row, a Diary feed item ([ADR 0275](0275-letterboxd-diary-is-read-from-the-public-rss-feed.md)) or a Collections import item ([ADR 0321](0321-collections-are-derived-from-provenance-and-exclusions.md)). The owner has no source of their own: a film they name can be added only by presenting it as one of those.

## Decision

1. An owner command approved through the guarded actions of [ADR 0293](0293-three-mcp-publications-and-target-tool-contract.md) is a source of TMDB movie admission, with its own source and proof kind `owner_manual`.
2. The command supplies TMDB movie ids only. Title and eligibility come from a TMDB movie document the server reads when it admits; supplied metadata is never proof.
3. The proof digest and the claim provenance bind the movie id, the approved command and the facts read from that document.
4. Admission uses the one coordinator of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), with its receipts, identity resolution, fences and refusals, and the exclusions of ADR 0256. The command overrides none of them.
5. The command creates Films only. A Film that already holds the id is answered as it is: no claim, title or removal changes.
6. The approved command stays in the guarded-action store. The admission batch does not re-assert it, unlike a Collections item; no schema, queue or scheduler is added.

Not decided: TMDB TV ids and Letterboxd ids supplied by the owner.

## Alternatives considered

- **Present the film as a Collections import item:** rejected, it would record a source that did not happen and create collection rows.
- **Present it as a Discovery admission row:** rejected for the same reason; it would claim a programme observation.
- **Store the command in D1 and assert it in the batch:** needs a migration; the command is already fixed by the server-issued confirmation.

## Consequences

An agent acting for the owner can add many films with one confirmation. A confirmation is not proof that a human approved (ADR 0293). A TMDB TV id given as a movie id names whatever movie holds that number; the server cannot detect it.

## Recovery and migration boundary

No migration and no data change on deploy. Reverting the code keeps admitted Films; an unwanted one is removed by the owner's Film removal ([ADR 0311](0311-owner-removes-a-film-from-the-catalogue.md)). This record authorizes no production admission.

## Evidence

- **Original decision:** [PR 2704 comment](https://github.com/vladimino/iptv-watchlist/pull/2704#issuecomment-8291576814)
- **Implementation:** the pull request that adds this file; `tests/film-admit-mcp.mjs`
- **Dated verification:** not recorded
- **Uncertainty:** production cost per admitted film is not measured
