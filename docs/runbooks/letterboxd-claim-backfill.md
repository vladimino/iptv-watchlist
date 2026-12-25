# Letterboxd claim producer and backfill (retired)

**Retired by [ADR 0295](../adr/0295-retire-the-separate-letterboxd-claim-producer.md) (accepted 24 December 2026).** The separate claim producer (`src/canonical-letterboxd-claim.js`, its relational planner and its callers) is removed. Unified admission ([ADR 0241](../adr/0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md)) is the one writer of a new `letterboxd` claim, and there is no repair path: nothing here is to be run. Stored claims, evidence, lineage and `claim_pending` entries are not deleted by the removal; the next Diary identity step clears a `claim_pending` entry it finds. The former preflight, L3 plan, activation and rollback text is in git history.

## Removed operators

AIR-1039 removed every operator of this runbook together with the reads of the empty `ratings_view` and `ratings_document` tables. Their operations are complete; the text and the code live in git history and are not to be run again.

- The AIR-559 one-off backfill (MCP tool `letterboxd_claim_backfill`, retired by AIR-971, and its cohort module): [applied on 21 November 2026](../evidence/d1-migration/air-559-letterboxd-claim-backfill-2026-11-21.md).
- The AIR-652 cohort preflight and its AIR-653 production wrapper: [dated capture](../evidence/film-person/air-653-cohort-preflight-2026-11-28.md).
- The AIR-653 historical cohort operator: the owner's L3 apply wrote all 15 claims and repeated dry runs answered `already_current` ([AIR-653](https://trello.com/c/YSPVkb1M), technical acceptance of 28 November 2026). A claim written by mistake is still corrected case by case after a separate owner decision ([ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)).

The production binding, private-output and error helpers that other operators used are now in `scripts/production-operator-support.mjs`.

## Nine pairs named only by the frozen link index (ADR 0274)

The one-off operator of the rule `frozen_index_pair_v1` ([ADR 0274](../adr/0274-pinned-frozen-index-pair-claims-then-lid-only-fence-on-film-claims.md)) was removed by AIR-1039: its input, `letterboxd/facts/links.json`, was [deleted on 23 December 2026](../evidence/d1-migration/air-996-personal-fact-records-deletion-2026-12-23.md). The claims it wrote are ordinary `film_external_id` rows; a wrong one needs a separate owner decision (ADR 0192).
