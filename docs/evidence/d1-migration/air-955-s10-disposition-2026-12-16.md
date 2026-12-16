# AIR-955 S10 disposition of the S9 residuals (2026-12-16)

Offline. No production read, write, upstream call or Film id. Inputs are the accepted [S9 body receipt](air-950-s9-body-2026-12-15.md) (pull request 1617), the [preflight](air-950-s9-preflight-2026-12-15.md), the [offline proof](air-950-s9-offline-2026-12-15.md), the [S9 runbook](../../runbooks/film-admission-historical-reconcile.md), the classifier `src/film-admission-historical-reconcile.js`, [ADR 0184](../../adr/0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) and [ADR 0256](../../adr/0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md). Nothing is re-measured. The AIR-930 cohort is not repeated.

## S9 totals

15,546 Films: 15,536 `no_change`, 4 `conflict`, 6 `lead`, 0 `insufficient_evidence`, 0 `s10_candidate` (4 + 6 + 15,536 = 15,546). Groups: lid absent and allowed 13,291; inferred trusted, already applied by AIR-930, 1,785; historical lid Film 406; owner collision 4; ADR 0184 lead 6. The only recorded intersection is historical lid Film with owner collision, 4.

`no_change` needs no action. A TMDB Film with no stored lid is complete under ADR 0256, and an AIR-930 inferred claim is already written. Neither is a defect or a gap.

## What the receipt does and does not identify

The receipt is counts only, by design. It names no Film, no lid and no per-Film reason code, so each of the ten cases cannot be told apart from the published facts. What is provable is the class of each group, from the classifier's own rules.

## The four conflicts

Provable from the receipt and the rules:
- All four are in the `owner_collision` group, and all four are historical `film:<lid>` Films (the one recorded intersection is 4).
- The classifier puts a Film in `owner_collision` for one of: an unsettled, untrusted or duplicate trusted claim, a canonical identity that does not match its one trusted TMDB claim, a redirect source, a TMDB lookup that lists another owner, or a lid already held by another Film. The receipt does not say which applies to which Film, and the four may differ.
- A conflict is never an S10 candidate and nothing in S9 or S10 may merge, move or guess a claim for it.

Not provable: which reason applies, whether any of the four is a real duplicate identity or a stored-data artefact, and whether any touches a retirement path. Absence of a lid is not evidence of error (ADR 0256).

Disposition: **owner review through the existing identity conflict handling, not a repair.** No repair package is proposed, because no repair is proven. The four are not declared fixed.

## The six leads

Provable from the rules: each of the six has exactly one trusted TMDB claim, no Letterboxd claim, and one stored `letterboxd_short_code` alias that no other Film holds (group `adr_0184_lead`). The classifier states that a stored alias is not ADR 0184 decision 2 proof and does not show retirement.

ADR 0184 decision 2 is proved by the writer's own planner at write time: the authoritative Ratings link, the TMDB claim, the retirement ledger and the absence of competing claims. S9 deliberately read none of these. So a lead is a possibility, not a defect and not a candidate. A lead is not an error either: a Film without a Letterboxd claim is a valid state.

Disposition: **no S10 apply.** The six stay on the existing ADR 0184 producer path, which claims a lid only when its own planner proves it. If the owner wants them looked at before that path reaches them, the existing read-only backfill `dry_run` in the [Letterboxd claim backfill runbook](../../runbooks/letterboxd-claim-backfill.md) is the existing instrument. Any resulting write is an L3 operation with its own card and owner plan, outside AIR-955.

## Retirement

S9 did not read the Ratings link or the retirement ledger, so nothing here proves or excludes a retirement blocker. What the receipt does show is that 15,536 of 15,546 Films need nothing. None of the ten has been shown to block retirement. Whether any of the four conflicts does is unknown and is not assumed either way. The ten are historical identity cases, separate from the S8 retirement chain.

## Recommendation

1. S10 is a **zero apply, no-op**: no write, no repair package, no new card for an apply.
2. The four conflicts are handed to owner review. The six leads stay with the existing ADR 0184 path. Neither group is reported as fixed.
3. No new production read is needed to close S10. An optional, owner-approved read could return reason codes for the four conflicts and the proposed lids' ownership for the six leads, with no identifiers published. It would only inform owner review. It is a separate decision, not a prerequisite, and it needs its own bounded envelope and GO before any request.

S10 is not Done until the owner accepts this disposition.

## Documentation and limits

Unknowns: the reason of each conflict, and the Ratings link and ledger state of each lead. Not re-derived: S9 counts. Nothing here authorizes a production operation.
