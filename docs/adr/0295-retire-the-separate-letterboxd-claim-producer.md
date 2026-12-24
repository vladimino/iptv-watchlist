# ADR 0295: The separate Letterboxd claim producer is retired; unified admission writes the `letterboxd` claim

**Status:** Accepted  
**Original decision date:** 2026-12-24  
**Recorded at:** 2026-12-24  
**Approval source:** [Product Owner decision, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2179#issuecomment-8041110989), 2026-12-24.  
**Related work:** [AIR-559](https://trello.com/c/733sRAxu), [AIR-549](https://trello.com/c/BgwRv3uw), [AIR-624](https://trello.com/c/g3Ka7qFa)  
**Supersedes:** [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md)   
**Superseded by:** None

## Context

ADR 0184 added a second way to write a trusted `letterboxd` claim: `src/canonical-letterboxd-claim.js` claims a lid on an existing Film after the Ratings domain has tied the lid to a TMDB movie. ADR 0241 later made the one Film admission write the claim of a verified lid in its own batch (`src/film-admission-unified.js`, provenance source `unified_admission`), and kept ADR 0184 as the repair path for historical Films.

Since the Stage A flip the only proof the producer accepts is `planRelationalLetterboxdClaim` (`src/personal-claim-planner.js`). It requires (also when the Film already holds the claim) `personal_lineage` rows for both `lb-<lid>` and `tmdb-<n>` naming one Film, plus an accepted pair proof. In the current code, `recordLineage` (`src/personal-facts.js`) has no caller under `src/` or `scripts/`, and the only other statement that changes these rows is the Film reassignment (`src/personal-reassignment.js`), which moves them between Films.

A production diagnosis of 24 December 2026 (aggregates only, supplied to the drafting of this record and not re-run by it) found:

- 41 `lb-` and 2240 `tmdb-` lineage rows, with no Film shared between the two sets, so no pair can pass;
- 26 claims written by unified admission;
- 25 Films that hold Personal facts and a `tmdb` claim but no `letterboxd` claim;
- `scripts/letterboxd-claim-producer-status.mjs` fails.

The producer is switched on (`LETTERBOXD_CLAIM_ACTIVATED=true`), so its callers still attempt it and keep retry state for attempts that cannot succeed on this data.

## Decision

Accepted by the Product Owner on 24 December 2026:

1. **Retire the separate claim producer.** ADR 0184, including its producer rule, backfill, `addOnly` repair write and its AIR-624 planner amendment, is superseded. No replacement repair path is built and the lineage rows are not backfilled to revive it.
2. **One writer of new admission-time lid claims.** A lid is claimed by the unified admission commit (ADR 0241) from a Letterboxd-first proof. It reuses the one existing owner of the verified `tmdb` claim and adds the missing `letterboxd` claim, with all of ADR 0241's refusals.
3. **Identity protections stay.** The ledger veto, revocation, single-valued and competing-claim rules that ADR 0241 and ADR 0255 cite from ADR 0184 and AIR-624 remain binding on unified admission and on every other reader or writer that applies them. This record retires a writer, not a rule.
4. **Amended references.** In ADR 0241, "the ADR 0184 path" (decision 3, rule 6) and every statement that keeps ADR 0184 as a repair or historical path no longer name an available writer. The ADR 0246 decision 6.3 exit for the claim planner is met by removing the planner.
5. **Nothing stored is deleted.** Existing claims (including those with source `ratings_alias_bridge`), evidence rows, receipts, lineage rows and Personal facts stay.

Not decided: any new repair writer for Films without a lid claim; removal of the `claim_alias_bridge` writer row, its database triggers or other schema (a separate migration decision); the lineage table and its reassignment handling.

## Alternatives considered

- **Keep the producer and write the missing lineage.** It would need a new lineage writer and a backfill to feed a second path for the same claim.
- **Keep it dormant.** Callers, retry state, a status script and tests would stay for a path that writes nothing.

## Consequences

Paths that lose their attempt, which already cannot succeed on the diagnosed data:

- the baseline import of the old ZIP flow (`ensureChunkClaims` in `src/letterboxd-facts.js`);
- the Diary identity handoff: the `claim_pending` entries, including the handoff that follows a repaired `link_failed` link. The `link_failed` link repair itself stays;
- the backfill and status tooling of ADR 0184.

The 25 Films keep their facts and `tmdb` claim and stay without a lid claim. Lookups by such a lid keep answering as they do now (ADR 0184 recorded `404 Unknown film` for marking one started by lid). A lid is attached only if a Letterboxd-first source later runs a verified admission for it; nothing guarantees that this happens, and a Diary entry whose link already exists is not sent to admission again. The `lid_tmdb_attach` operator (`src/letterboxd-lid-attach.js`, ADR 0217) is not a substitute: it adds a TMDB claim to a lid-only Film, not a lid to a TMDB Film. If these Films need a lid, that is a separate decision.

A Film reassignment could in principle have brought both lineage keys onto one Film and let a pair pass; that possibility is given up.

## Recovery and migration boundary

Code removal only; it is reversible by restoring the code. No migration, flag, Task, production write or data deletion is authorized. Claims already written are unaffected by the removal or by its rollback.

## Implementation inventory (after acceptance)

- `src/canonical-letterboxd-claim.js`, `src/personal-claim-planner.js` and their `build.mjs` entries;
- the claim handoff and `claim_pending` handling in `src/letterboxd-diary-identity.js` and `src/letterboxd-facts.js`; entries already stored must be cleared or ignored by ordinary code, not by a data operation;
- `ensureChunkClaims` in `src/letterboxd-facts.js`;
- `claimFenceEvidence` in `src/identity-evidence-writer.js`, whose only importer is the claim module;
- `src/canonical-film-external-ids-producer.js`, whose only importer is the claim module (check ADR 0133 before deleting);
- `scripts/letterboxd-claim-producer-status.mjs` and the claim-planner entry of `scripts/personal-consumer-inventory.mjs`;
- tests of the above and their entries in the test classification and mutation lists, keeping the veto and admission coverage;
- the `claim_pending` preservation in the owner requeue (`src/personal-control.js`);
- the `claim_alias_bridge` identity-evidence writer loses its only live producer: update `docs/runbooks/identity-evidence-writer-activation.md` (no schema removal is decided here);
- the backfill link in `docs/runbooks/README.md`;
- `docs/runbooks/letterboxd-claim-backfill.md` and the claim-producer descriptions in the architecture and reference documents;
- the supersession marks on ADR 0184 and the registry.

## Evidence

- **Original decision:** Accepted 2026-12-24 ([decision record](https://github.com/vladimino/iptv-watchlist/pull/2179#issuecomment-8041110989)).
- **Implementation:** none.
- **Dated verification:** the 24 December 2026 diagnosis counts above; code statements read on `main` at `00b09322`.
- **Uncertainty:** the counts are a dated observation; whether any current client marks a Film started by lid was not checked here.

## Follow-ups

The inventory above under its own card.
