# AIR-930: historical inferred claim provider proof on a local workerd D1 (12 Dec 2026)

[AIR-930](https://trello.com/c/QuhaihaU), [ADR 0255](../../adr/0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md). **Offline only: no production read or write.** The real historical writer, both correction branches and a Personal planner consumer unit were committed through `fenced.commit` and `DB.batch` on a disposable local workerd D1 (Miniflare) built from the current migration chain plus the staged Personal schema, with synthetic ids. The Cloudflare D1 expression-depth limit of 100 applies there, unlike the sqlite3 stand-in's 1000. The pattern is the AIR-826 harness; no new infrastructure.

## Reproduce

```bash
node scripts/air-930-historical-workerd.mjs
```

Every scenario runs on a fresh D1. In the late-movement scenarios a hook injects the movement immediately before the batch that carries the hoisted ledger statement, and the output reports `hookReached` so the guarded commit is proven to be the batch that was hit.

## Result

| Scenario | Aggregate outcome |
| --- | --- |
| writer | state=written, claim=1, accepted=1, withdrawals=0, applied=1, bigBatches=1 |
| writerLateCompetitor | state=refused, reason=moved_during_commit, hookReached=1, claim=0, accepted=0, withdrawals=0, applied=0 |
| writerMovedAuthority | state=refused, reason=moved_during_commit, hookReached=1, claim=0, accepted=0, withdrawals=0, applied=0 |
| correctionRemoval | state=removed, replay=already, claim=0, accepted=1, withdrawals=1, applied=2 |
| correctionRemovalLateProof | state=refused, hookReached=1, claim=1, accepted=1, withdrawals=0, applied=1 |
| correctionIndependent | state=withdrawn, replay=already, claim=1, accepted=1, withdrawals=1, applied=2 |
| correctionIndependentLateWithdrawal | state=refused, hookReached=1, withdrawalOfAcceptedRow=0, claim=1, applied=1 |
| personalConsumer | planned=pass, statements=1, guards=9, lateOutcome=film_person_precondition, hookReached=1, claimsBefore=0, claimsAfterLate=0 |
| personalConsumerCommit | state=applied, claim=1, applied=1 |

## Reading

- The writer commits claim, accepted row and applied receipt in one batch at the provider limit (`bigBatches` counts the batches carrying the recursive reduction).
- A competing export code or a moved Film/Person generation after the plan rolls the whole batch back: no claim, no accepted row, no applied receipt, typed `moved_during_commit`.
- Removal: the claim is removed and exactly one scoped withdrawal is written; exact replay is a no-op. A late independent proof fails the removal batch and the claim stays.
- Independent-proof branch: only the accepted row is withdrawn and the claim stays; exact replay is a no-op. A late withdrawal of that proof writes nothing.
- Personal consumer: the planner's nine guards and its hoisted statement composed into the real external-ids unit with its receipt commit on the provider; a withdrawal of the accepted inference landing before the commit rolls the unit back whole.

Limits: synthetic data on one local workerd; it proves the statements and the unit at the provider's limit, not production behaviour. The sqlite stand-in regression at `exprDepth: 100` stays in `tests/historical-inferred-claim.mjs`.

## Round 4 addendum: exact recomputed uniqueness (2026-12-12)

The year witness of the `recomputed` basis is now the exact read-set (film id, trusted TMDB value, original title of every trusted Film of that stored year), asserted by its own commit guard, instead of count and title checksums. Two additional scenarios of the same harness prove it on the provider (same command, `node scripts/air-930-historical-workerd.mjs`): `recomputedSameLengthRename` (another trusted Film of that year renamed to a title of the same length and edge code points after the plan) and `recomputedUntrustedBecomesTrusted` (an untrusted same-title Film becomes a trusted TMDB owner after the plan). In both a positive control without the late movement plans `pass` on the `recomputed` basis, the late movement is injected before the guarded batch (`hookReached` 1), and the unit rolls back whole: `moved_during_commit`, no claim, no accepted row, no applied receipt. The other nine scenarios are unchanged.
