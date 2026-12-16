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
- The classifier puts a Film in `owner_collision` for mechanisms that include (non-exhaustive): an invalid claim flag, an unsettled, untrusted or duplicate trusted claim, a canonical identity that does not match its one trusted TMDB claim, a redirect source, a TMDB lookup that lacks the Film's own row or lists another owner, a lid already held by another Film, and a lid shared corpus-wide as a claim, alias or historical suffix (`proposed_lid_shared`). The receipt does not say which applies to which Film, and the four may differ.
- A conflict is never an S10 candidate and nothing in S9 or S10 may merge, move or guess a claim for it.

Not provable: which reason applies, whether any of the four is a real duplicate identity or a stored-data artefact, and whether any touches a retirement path. Absence of a lid is not evidence of error (ADR 0256).

Disposition: **unresolved, with no repair proposed.** No repair is proven. The four are not declared fixed, and they have not been handed to any owner review workflow: the receipt carries no Film ids or reasons, so no case-specific correlation to an existing workflow or durable reference exists. The owner has two distinct choices:
- **Defer the unresolved aggregate** and accept the explicitly stated unknowns. This is what a zero-apply S10 closure rests on.
- **Case-specific private review later.** That needs an owner-private correlation of each Film to its reason, or existing durable references to them, as input. A reason-code-only read would not identify a Film and so would not support per-case review. Any new production read for this is separately scoped and approved, and no id is published.

## The six leads

Provable from the rules: each of the six has exactly one trusted TMDB claim, no Letterboxd claim, and one stored `letterboxd_short_code` alias that no other Film holds (group `adr_0184_lead`). The classifier states that a stored alias is not ADR 0184 decision 2 proof and does not show retirement.

S9 did inspect TMDB claims, redirects, ownership and competing stored claims and aliases. It did not read the complete ADR 0184 proof: the authoritative Ratings link and markers, and the retirement and identity evidence ledgers. The writer's own planner proves those at write time.

So each of the six is a valid admitted Film with unresolved, optional Letterboxd evidence. It is eligible for the existing proof path only if a qualifying verified offer occurs. ADR 0184 decisions 5 and 6 and the backfill runbook distinguish verified admission-event offers, published-programme-derived dry-run scope and explicitly supplied private pairs. Nothing in the receipt shows that these six are in any of those cohorts, and the receipt has no pair ids. There is no guaranteed catch-up. A targeted dry run would need the actual cohort or inputs (the private pairs), which this receipt cannot supply, and the generic dry run is not shown to address them.

Disposition: **no S10 apply.** Any claim write is an L3 operation with its own card and owner plan, outside AIR-955.

## Retirement

S9 did not read the Ratings link or the retirement ledger, so nothing here proves or excludes a retirement blocker. 15,536 of 15,546 Films need nothing. A zero-apply S10 is not evidence that the four conflicts cannot affect a particular retirement, and it is not permission to ignore them. S11a to S11c keep their own per-item reader and writer checks and any applicable historical repair or identity exit conditions.

## Recommendation

1. S10 is a **zero apply, no-op**: no write, no repair package, no new card for an apply.
2. The four conflicts stay unresolved and the six leads stay valid Films with optional unproven evidence. Neither group is reported as fixed. Closing S10 as zero apply requires the owner to accept the deferred unknowns explicitly.
3. No new production read is needed to close S10. Case-specific review of the conflicts would need an owner-private Film-to-reason correlation, scoped and approved separately. It is not a prerequisite.

S10 is not Done until the owner accepts this disposition.

## Documentation and limits

Unknowns: the reason of each conflict, and the Ratings link and ledger state of each lead. Not re-derived: S9 counts. Nothing here authorizes a production operation.
