# ADR 0299: The owner checks one Film against its Letterboxd page, and a wrong code moves with its marks

**Status:** Accepted
**Decision date:** 2026-12-25
**Selected option:** A button only; no background or bulk check; a wrong code and its marks move at once, with «Вернуть как было»
**Approval source:** [Product Owner decision, recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2261#issuecomment-8063392810)
**Related work:** [AIR-1121](https://trello.com/c/oZ7UmqGx)
**Supersedes:** None. It **amends** [ADR 0255 Amendment 1](0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md#amendment-1-accepted-air-1039-the-writer-and-the-owner-correction-have-no-tool), point 3
**Superseded by:** None

## In plain words

A Film is a TMDB record. What can be wrong is the link from a Letterboxd entry to it: then the owner's rating or view sits on another film. The owner presses «Это не тот фильм» on the Film card. The platform opens that one Letterboxd page, reads the TMDB title it names, and if it is another one, moves the code and what came from it to the right Film.

## Context

ADR 0255 accepted 1,785 pairs by title and year, and Amendment 1 recorded that no tool corrects a wrong one. The false-match rate is unmeasured. Letterboxd restricts automated requests, and a block would also stop the ordinary sync.

## Decision

1. **Trigger.** Only the owner's press, for one Film. No scheduled, background or bulk check.
2. **Which Films.** A Film with exactly one trusted Letterboxd claim and a trusted TMDB (movie or TV) claim. It applies to any such claim, not only `historical_inferred_v1`. A lid-only Film has nothing to compare and shows no button.
3. **Check.** One Letterboxd film page by the code (the `boxd.it` address and its redirect), through the shared cooldown, then the TMDB document of the id the page names, judged by the checks of the rated-archive import. A page that cannot be opened or is not unambiguous changes nothing. The same TMDB title writes nothing.
4. **Right Film.** The Film that owns the named TMDB id. A movie the catalog does not hold is first admitted through unified admission (ADR 0241). A series it does not hold, or a Film that already has a Letterboxd code, changes nothing.
5. **Move, in one D1 batch.** The Letterboxd claim, with provenance `{source: owner_film_check, recheck: {from, previous, reassignmentId, marks}}`, and only the Personal rows that came from that code: facts and floors with `source_key` `letterboxd:<lid>` or `letterboxd_export:*`, their rating history, Diary viewings of the code (or with no Letterboxd key), the lineage `lb-<lid>`, attributed source observations and the removal lookup. Owner marks and rows read through a TMDB id stay. Where both Films hold one mark, the newer observation (for a viewing, the larger count) stays and the other is kept whole in `personal_displaced`. The move is a `merge` entry in the reassignment ledger (ADR 0246); no schema is added.
6. **Undo.** «Вернуть как было» is the reverse move (a `split` entry that reverses the first): it also takes back what was later written under the code, returns the set-aside rows and restores the claim's earlier trust and provenance. The card offers it for as long as the moved claim says where it came from.
7. **No veto.** The check writes no identity evidence and no veto for the old pair. ADR 0255's read projection needs the claim, which has left the old Film.

## Consequences and limits

- Metadata the old Film may have taken from the wrong Letterboxd page is not cleaned.
- Membership of the Watchlist is not moved.
- A wrong pair is found only when the owner notices it.
- A TMDB-only admission stays in the catalog after an undo.

## Alternatives

A background or bulk verification of the 1,785 pairs: rejected by the owner (upstream restrictions, shared block risk). Asking before the move: rejected in favour of an immediate move with an undo.
