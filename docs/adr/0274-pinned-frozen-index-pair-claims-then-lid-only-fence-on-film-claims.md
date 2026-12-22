# ADR 0274: Nine pairs that only the frozen link index names get their Film claim by a pinned one-off rule, and then the lid-only admission fence stops reading that index

**Status:** Accepted  
**Original decision date:** 2026-12-22  
**Recorded at:** 2026-12-22  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/1937#issuecomment-7967660907  
**Related work:** [AIR-996](https://trello.com/c/gGJNCd75)  
**Supersedes:** None. Amends [ADR 0217](0217-source-independent-film-admission.md) decision 5b (the clause that requires a positive observation of `letterboxd/facts/links.json`), and adds one bounded exception to the proof of a `letterboxd` claim of [ADR 0184](0184-durable-letterboxd-external-id-claim-from-the-ratings-alias-bridge.md) and [ADR 0246](0246-personal-facts-are-d1-native-relational-facts-by-film-id.md).  
**Superseded by:** None

## Context

ADR 0217 decision 5b fences a lid-only admission on the parts of `letterboxd/facts/links.json` that were read. Since the Stage A flip that document is frozen, and AIR-996 deletes it. Identity is held by `film_external_id`.

Read-only production checks on 22 December 2026: 15 Letterboxd ids that the document pairs with a movie had no `letterboxd` claim, each with exactly one trusted, non-conflicting Film for the movie. Six have a `film_rated_admission` row with that source code, which decision 5b already refuses on. Nine have no such row. For those nine the existing claim writer refuses: after the flip it requires lineage for both legacy keys and only the movie key has it, and the identity ledger neither accepts nor vetoes the pair. Their fact records name both ids and carry facts from the owner's Letterboxd export. Ids without a movie alias in the document have no movie id in their fact record either. No lid-only admission exists.

## Decision

1. **Rule `frozen_index_pair_v1`, for these nine pairs only.** A trusted `letterboxd` claim is written when Stage A is open at its flip generation; the document names both ids on one record and no other alias names it; that record links both ids and carries no inference mark (`identity`, `inferredPairs`); the movie has exactly one trusted Film and the Film holds no other Letterboxd id; the identity ledger does not veto the pair; and no admission row contradicts it. The same conditions on the documents, the Film and the stage are asserted again inside the write batch.
2. **One operator, pinned.** `scripts/letterboxd-frozen-pair-claim.mjs` accepts only the cohort whose digest it carries. No runtime path uses the rule. The write needs its own owner approval.
3. **Then the fence.** After the nine claims are read back, and after a recorded flip, the lid-only admission no longer reads or fences on `links.json` and derives no movie alias from it or from the fact records. The other predicates of decision 5b are unchanged. The `ratings_tmdb_link` hold and the "no Ratings TMDB alias" condition of decision 6 no longer arise after the flip. Before the flip nothing changes.

Besides what is named above (decision 5b of ADR 0217 and its two consequences in that ADR, and the bounded proof exception) no decision changes. This ADR does not activate lid-only admission and does not authorize the write or any deletion.

## Alternatives considered

Presented to the owner on 22 December 2026:

1. Write nothing, fence on claims, and check the nine pairs before lid-only admission is ever enabled. The risk is deferred, not removed.
2. Claim the nine pairs by a new pinned rule, then fence on claims. **Selected.**
3. Keep reading `links.json`. The document could never be deleted.

An earlier answer selected claiming them through the existing writer; that writer refuses them, so the option was not executable.

## Consequences

The evidence of these nine claims is weaker than an identity proof: it is the pairing the system itself stored when it imported the export. The claim provenance names the rule, so they can be found again. A pair inferred before the inference marks were recorded would carry none and is accepted by this rule; that residual risk is taken for these nine. The frozen document loses its last role in admission. The six rated-admission ids stay without a `letterboxd` claim; decision 5b keeps refusing a lid-only Film for them.

## Recovery and migration boundary

A wrong claim is repaired only under a separate owner decision that names the Film and the exact writes (ADR 0192 decision 7); there is no automatic undo. The fence change is reversible while the document exists.
