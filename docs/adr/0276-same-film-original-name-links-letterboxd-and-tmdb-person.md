# ADR 0276: One Film's Letterboxd credit and TMDB `original_name` in the same role link the two source Persons of one human

**Status:** Accepted  
**Original decision date:** 2026-12-23 (Europe/Madrid). Selected option: **Accepted**, the option as recorded in this ADR at head `bd7cce10`  
**Recorded at:** 2026-12-22  
**Approval source:** [Product Owner decision recorded by the Delivery Controller](https://github.com/vladimino/iptv-watchlist/pull/1938#issuecomment-7973705137)  
**Related work:** [AIR-1013](https://trello.com/c/v0KwICCg)  
**Supersedes:** None. Amends [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) decision 3 (identity evidence) and, for bridge trust and admission, [ADR 0242](0242-native-person-key-is-role-neutral-identity.md)  
**Superseded by:** None

## Context

One human exists as two canonical Persons, one from Letterboxd and one from TMDB. Recorded on AIR-1013 (code and read-only D1, 2026-12-22): no runtime path unites a Letterboxd and a TMDB record; the existing `co_credit` merges came from the one-off reconciliation of 2026-12-08; Catalog Enrichment writes the credits of one source namespace per Film ([ADR 0219](0219-discovery-film-enrichment-and-refresh.md), [ADR 0269](0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md)), so a new Film never stores the pair of credits `co_credit` needs.

## Decision

**Evidence.** On one Film with a trusted TMDB movie id, in the same role, the Letterboxd credit name equals the TMDB response's `original_name` (compared by `personFold`; the localized `name` is never compared), with exactly one person of each side carrying that name in that role over the whole response, and one Letterboxd slug corresponding to one TMDB id across roles. The TMDB response of that Film is the evidence although its TMDB credits are not stored.

**Stored form.** A bridge assertion `tmdb_person=<id>` on the Letterboxd record, trusted on this rule alone (ADR 0242 kept the two-statement agreement of ADR 0236 decision 2; this rule is a second way to trust a bridge), with provenance `film_original_name`, the Film, the movie, the role and both names.

**Effect.**

- Both Persons exist: they are merged through the append-only ledger (`external_bridge`), with a redirect for the retired id and claims re-derived in the same fenced batch.
- The TMDB Person does not exist yet: the Letterboxd Person claims the TMDB key. The admission of a new TMDB record now reads the claim of its native key, and the shared resolver decides the union. This applies to any trusted `tmdb_person` claim, not only to one created by this rule.
- TMDB first, Letterboxd later: the first case, when the Letterboxd credit is linked.

**Never automatic.** An ambiguous or one-to-many name; a rejected row of the pair; a split or reverted merge of one of its records; another TMDB identity on the Letterboxd side; another Letterboxd identity on the TMDB side; the id asserted by a third Person; disagreeing IMDb or Wikidata keys. An owner `different` has no stored verdict (ADR 0242): its stored forms are the rejected row and the split or reverted merge, and both block the pair permanently. Each writing batch proves these facts again and fences the revisions read.

**When it runs.** In the Catalog Enrichment credits step, when Letterboxd is the chosen credit source and the Film has a trusted TMDB id: the TMDB answer is then a required input of the link, and both complete credit lists are fetched. Linking never blocks credit writes. A local stop (statement budget, publication hold, lost lease, moved control) before any writing batch of the link is not a failure (ADR 0219): the step returns partial and counts nothing. A failed, deferred or unanswered link keeps the Film's credits row due (with the ordinary backoff and `deferred_repair` escalation), and the pair is decided again. A merge that the stored evidence refuses is reported as a conflict and not retried. Replay writes nothing.

**Display.** A joined Person without an accepted name keeps showing the Russian spelling that TMDB gave as `name`: in the fallback only, a Cyrillic `name` of a TMDB record comes before the other source names. The accepted-name hierarchy is unchanged.

**Unchanged.** The one-namespace credit write rule; `co_credit` over stored credits; the resolver; a name alone, a transliteration, a portrait or AI output is never identity. No migration, no new queue, flag, state or Scheduled Task.

**Not decided.** Running the rule over the Films already enriched: that is a separate, owner-approved run.

## Alternatives considered

- **Wikidata Letterboxd-slug bridge.** Rejected: a probe found 3 of the owner's 11 examples and 0 of 50 random slugs.
- **Manual confirmation of every pair.** Rejected: the owner chose automatic linking with correction afterwards (AIR-1013, 2026-12-22).

## Consequences

Duplicates are removed as Films are enriched, without a second credit namespace. A wrong join needs two different people to carry one name in one role of one Film, one in each source and nobody else; it is reversible. When both sides hold the TMDB key, ADR 0236's survivor rule picks the smallest id, the Letterboxd Person. The link writer is a second runtime caller of the membership writers, which have no legacy projection: a return to legacy Person authority shows the two Persons as before the link.

## Recovery and migration boundary

The owner corrects a wrong link by rejecting the assertion and detaching the records (ADR 0242, ADR 0270); neither is redone automatically. No record, credit, alias or legacy row is rewritten. This record authorizes no production run or data write.

## Evidence

- **Original decision:** AIR-1013, owner choice of the matching rule, 2026-12-22; the text of this record was accepted on 2026-12-23 ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/1938#issuecomment-7973705137)).
- **Implementation:** [`src/domain/person-name-link.js`](../../src/domain/person-name-link.js), [`src/canonical-person-name-link.js`](../../src/canonical-person-name-link.js), [`src/catalog-enrichment-producer.js`](../../src/catalog-enrichment-producer.js), [`tests/canonical-person-name-link.mjs`](../../tests/canonical-person-name-link.mjs), [`tests/canonical-person-name-link-producer.mjs`](../../tests/canonical-person-name-link-producer.mjs).
- **Dated verification:** not recorded.
- **Uncertainty:** how many existing duplicates the rule covers is not measured; a TMDB `original_name` in a non-Latin script never matches a Latin Letterboxd name.

## Follow-ups

AIR-1013: the owner-approved run over existing Films.

## Amendment (Accepted, AIR-1311): a non-Latin `original_name` is compared by the `en-US` name too

**Accepted** 2026-12-31 by the Product Owner: for a name not in Latin letters, agreement with the English TMDB name in the same Film and the same role is enough ([approval source](https://github.com/vladimino/iptv-watchlist/pull/2638#issuecomment-8240044851)). The acceptance covers that rule (decision 1) only. Decisions 2 to 5, the switch and the limits are engineering choices, not the owner's, and nothing here authorizes the backlog run, a flag change or another production action. Where the text above differs, this section applies. It also amends [ADR 0296](0296-owner-film-and-people-admin-with-platform-checked-person-names.md) (the duplicate queue and the originals rule of amendment 4).

**Problem.** A TMDB `original_name` in a non-Latin script (Jet Li: 李连杰) never equals a Latin Letterboxd name, so such pairs stay duplicated.

**Owner's decision.**

1. When `original_name` has no Latin letter, the Letterboxd name is also compared with the `name` that the `en-US` credits of the same Film give the same TMDB id. Same role, one person on each side over the whole response, one slug to one id, and every refusal above. A Latin `original_name` is never replaced by the English name. The request is made only for a Film that still has an unmatched Letterboxd name.

**Engineering choices.**

2. The link refuses a pair the owner declared different («Это разные люди», `person_duplicate_dismissal`), read before the write and asserted inside the batch.
3. «Возможные дубли» does not offer a pair whose trusted `tmdb_person` ids, bridge claims included, have nothing in common.
4. The originals comparison of ADR 0296 amendment 4 does not apply to two People who hold one trusted `tmdb_person` id.
5. A backlog run over the Films with a stored Letterboxd credit whose Person holds no TMDB id, from stored credits and names (no Letterboxd request), one TMDB request per such Film, with a preview that writes no Person. It has no cap of its own; it stops near a Cloudflare platform limit and resumes.

**Switch.** `PERSON_NAME_LINK_ENGLISH` = `off` (default) | `preview` | `on` governs decisions 1 and 5. Decisions 2 to 4 only narrow what is written or offered and are not switched. No migration.

**Limits.** An `en-US` name is TMDB's editable romanization, weaker than an original name; the one-to-one rule over the cast of one Film is what bounds a wrong join, which stays reversible. In the backlog run a Letterboxd credit without a slug is not stored, so it is not counted as a namesake.


**Later (AIR-1311, Accepted 2026-12-31).** A name wholly inside the other, on one Film and role with no other candidate, also matches: [ADR 0296 amendment 6](0296-owner-film-and-people-admin-with-platform-checked-person-names.md#amendment-6-accepted-air-1311-a-contained-name-on-one-film-and-role-and-a-person-with-no-film-merge-without-the-owner).
