# Historical inferred claims: H2/H3 executable contract

**Status:** dormant contract (AIR-930, H1; [ADR 0255](../adr/0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md), Accepted 2026-12-12). Merging H1 authorizes no production read or write. H2 (dry run) and H3 (apply) need their own owner-approved cards and the L2/L3 gates of [authorization](../process/authorization-and-escalation.md).

## What runs

`scripts/historical-inferred-runner.mjs` drives `src/historical-inferred-claim.js`. It embeds no production binding and no credential: the authorized executor supplies `--env-module` (exporting `createEnv()` and optionally `candidates`), the private cohort file `--cohort` (the pinned original pre-ADR freeze) and the private `--pin` file `{freezeDigest, cohortDigest, frozenAt, ruleDigest}`. Both files stay outside GitHub, fixtures and logs. The output is aggregate-only (counts by verdict, reason and basis, digests); per-pair detail goes to the private `--detail-out` file.

## Contract

1. **Dry run (default).** Plans every pair; writes nothing; prints `cohortDigest`, `planDigest`, `ruleDigest`, counts by verdict/reason/basis and `already`. A cohort digest that differs from the pin, a rule pin that is not the current rule text, or any malformed entry refuses the run.
2. **Apply.** Needs `--apply --confirm-go --request-id <id>` plus `--expected-count`, `--expected-cohort-digest` and `--expected-plan-digest` copied from an owner-reviewed dry run. The plan is derived again; any difference refuses with zero writes. Pairs are written one after another (never in parallel) and the run **stops at the first pair that is not proved or whose outcome is unknown**; at most `HISTORICAL_RUN_CAP` (12) pairs per run, the rest is reported as `remaining`, never dropped.
3. **Readback.** Every written pair is read back strictly (the trusted claim, its provenance, the in-force accepted row, the evidence row). An unreadable pair makes the run `unverified`, never `complete`.
4. **Replay.** A pair already written reads `already` and is a no-op; the same pinned plan may be run again. A pair with an unsettled receipt is never retried by the runner (`noReplay`); recovery is a separately approved decision with a new dry run.
5. **Stop conditions.** Authority not `d1`/`open`, a moved generation, an unreadable source, a conflict or `not_proved` verdict, an unknown outcome or a failed readback.

## The two bases

`recomputed` needs the retained raw export name and year, the Film's stored original title and year, a normalized-name and exact-year match and a `candidates` index proving the movie is the only candidate. Otherwise `persisted_basis` stands on the persisted matcher provenance of the exact pair, and a missing raw name or year is **not** required. An available raw input that contradicts the Film is a `conflict` (`raw_contradicts_match`), never a fallback. The source root digests differ per basis and the evidence row's `source_ref` records the basis.

## Private handoff with the AIR-902 executor

H2 needs, privately and never on GitHub: the pinned freeze manifest and cutoff, the cohort file, the retained raw inputs where they exist, and the `candidates` index if `recomputed` is wanted. The executor returns aggregate counts and the three digests. The binding that reads the real D1 is the authorized executor's own and follows the existing strict, bounded, no-read-side-effect conventions of `scripts/letterboxd-claim-historical-production.mjs`.

## Correction

`correctHistoricalInferredClaim` is explicit and owner-gated: it needs the exact film id, pair, accepted-row key and an owner-approved reference. With an independent authoritative proof of the same pair only the accepted row is withdrawn; otherwise one batch removes the claim and inserts the scoped withdrawal. Every evidence row is retained and the exact retired pair is not reattached. A correction to another Film attaches normally.

## Documentation impact

[Film/Person reference](../reference/domain/film-person.md), [lifecycle architecture](../architecture/film-person-lifecycle.md), [Letterboxd user facts](../reference/integrations/letterboxd-user-facts.md).
