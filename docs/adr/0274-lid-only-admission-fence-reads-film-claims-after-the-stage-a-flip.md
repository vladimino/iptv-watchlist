# ADR 0274: After the Personal Stage A flip the lid-only admission fence reads Film claims and admission rows, not the frozen link index

**Status:** Accepted  
**Original decision date:** 2026-12-22  
**Recorded at:** 2026-12-22  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/1937#issuecomment-7966952001  
**Related work:** [AIR-996](https://trello.com/c/gGJNCd75)  
**Supersedes:** None. Amends [ADR 0217](0217-source-independent-film-admission.md) decision 5b, only the clause that requires a positive observation of `letterboxd/facts/links.json`.  
**Superseded by:** None

## Context

ADR 0217 decision 5b fences a lid-only admission on the parts of `letterboxd/facts/links.json` that were read: a lid that document pairs with a TMDB movie is not admitted lid-only. Since the Stage A flip ([ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md)) the document is frozen: nothing can correct it, and AIR-996 deletes it. Identity is held by `film_external_id`.

Read-only production checks on 22 December 2026: the document pairs 2264 Letterboxd ids with a movie; 15 of them had no `letterboxd` claim, each with exactly one trusted, non-conflicting Film for the movie. Six of the 15 have a `film_rated_admission` row with `source_code` equal to the id, which decision 5b already treats as a refusal. Nine have no other evidence. No lid-only admission exists.

## Decision

After a recorded Stage A flip the lid-only admission does not read or fence on `letterboxd/facts/links.json`, and derives no movie alias from it or from the fact records. The identity evidence is the other predicates of decision 5b, unchanged: no `film:lb:<lid>` Film or redirect, no `film_external_id ('letterboxd', <lid>)` of any trust, no `film_lid_admission` row for the lid and no `film_rated_admission` row with `source_code = <lid>`, together with the marker generations, the epoch fence and the owned attempt. Before the flip decision 5b is unchanged.

**Order.** The nine pairs are bound to their existing Films first, as trusted `letterboxd` claims through the existing ADR 0184 writer under a separate owner operation approval, and read back. The code that stops reading the document is delivered after that readback.

This ADR does not activate lid-only admission, does not authorize the claim write or any deletion, and changes no other decision of ADR 0217 or ADR 0241.

## Alternatives considered

Presented to the owner on 22 December 2026:

1. Bind the unclaimed pairs, then fence on claims. **Selected.**
2. Keep reading `links.json`. No change, but the document can never be deleted and AIR-996 cannot complete.
3. Fence on claims without binding. A second Film could be created for a movie that already has one.

## Consequences

The frozen document loses its last role in admission. A pairing known only to that document is no longer evidence; after the binding none of the pairs counted above is in that state.

## Recovery and migration boundary

The code change is reversible while the document exists. A claim written by mistake is corrected case by case under ADR 0192. No migration, flag, Task or deletion follows from this ADR.
