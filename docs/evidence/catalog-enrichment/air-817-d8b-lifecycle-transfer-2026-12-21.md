# AIR-817 D8b: lifecycle-transfer residual paths (21 Dec 2026)

Dated contract note for [ADR 0269](../../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Proposed**). Not a second census. Not a parity PASS. Not a production retirement GO.

## Source

- One production credits census, 21 Dec 2026 01:53–02:04 Europe/Madrid, checkout `2ece1f9f`, catch-up closed, cohort 15 873, snapshot `observed`. Aggregate posted on [AIR-897](https://trello.com/c/vdnOqIlv#comment-6b287d67fcc01a38a2b40df8).
- Engine pins: [AIR-817 D8b production envelope](air-817-d8b-production-envelope-offline-2026-12-21.md). Offline engine: [AIR-962](air-962-credits-parity-census-offline-2026-12-16.md).
- Owner concept C + C-gap: [AIR-817](https://trello.com/c/Rqg2B3EJ#comment-6b29368d94a678753d4502cb).

`claims.liveParity` and `claims.retirementReady` are false even for `immutable_replica`. AIR-897 consumes this as **O2 with gaps**.

## Observed classes and further enrichment path

| Class | Count | Further path after EPG `film_credits` retirement | Lost path? |
| --- | ---: | --- | --- |
| `plan_current` | 12 242 | C1 refresh/recheck of the published source | no |
| `plan_resumable` | 1 992 | C1 drain of remaining slots | no |
| `pending_no_expected:due` | 1 225 | C1 due work publishes an expected set | no |
| `typed_gap:credits_other_namespace` | 405 | C1 still plans one applicable source; extras stay visible (ADR 0269 Decision 4) | no |
| `plan_incomplete:untyped_outcome` | 7 | Film stays eligible; map onto closed vocabulary or reopen as due | no |
| `identity_conflict` | 2 | Existing identity isolation / disagreement; credits ineligible until identity repair | no |
| extras | 51 pairs on 34 `plan_current` TMDB Films; 2 extra resumable TMDB actors | preserved add-only extras; do not freeze writes | no |

Ordinary due/retry = 3 217 (`plan_resumable` + `pending_no_expected:due`). That drains on C1; it is not a retirement gate.

## Namespace-gap mechanism (not only the typed class name)

Current `Plan.creditSource` treats **all** stored `film_person_credit` namespaces. Mixed extras freeze C1 as `credits_other_namespace`. After Accepted ADR 0269, source choice uses applicable anchors and any published C1 expected set; extras of the other namespace remain stored. Resolution is add-only upsert of the chosen source, not DELETE.

## Wiring at the census SHA

Read on later `main` `2d45ca5f` (same contracts; no runtime change in the ADR PR):

- `epg_commit.requires` = `film_facts`, `person_mutation`, `person_state`, `film_credits`
- `liveCoverageObligations` / `COVERAGE_KINDS` = `film_facts` \| `film_identity` (credits not coverage)
- Repair-lite applies `film_facts` and dependent person/credits; a credits failure blocks settle

ADR 0269 would drop `film_credits` from requires, repair-lite and settlement in one production slice with `peopleOf` emission. Person units stay. Metadata stays AIR-818.

## What this note is not

No production read, second walk, writer disable, flag, queue, or new Trello card. Residual counts after 21 Dec 2026 are unknown until a later authorized read.
