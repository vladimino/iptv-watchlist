# AIR-873: offline proof of the v58 to v67 window (6 Dec 2026)

**Scope:** offline scratch SQLite only, run by `tests/d1-migration-window-v58.mjs` against the operator `scripts/d1-migration-window-production.mjs` (`--window v58`). No production access, no D1 read or write, no Worker or Scheduled Task change. This is not an apply, not a read-only production status, and not an L3 plan or GO. Procedure: [v58 window runbook](../../runbooks/d1-migration-window-v58-v67.md). Card: [AIR-873](https://trello.com/c/ErCrobvC).

## Populated predecessor

The test builds one v58 database through the real migration chain, opens the Film/Person marker at `d1`/`open`, and writes the card's sizes through the real triggers: 19,816 identity evidence rows (`0061`), 6,034 applied receipts over 4,984 revisions (`0063`), 1,060 enrichment signals and one scope row (`0065`), 44 finished ticks (`0066`), 22 stopped Producer chains of which 3 carry recovery attempts (`0067`). Each scenario runs on a copy.

## Result

| Check | Result |
| --- | --- |
| Manifest pins and regenerated reference | the nine files match blob and SHA-256; the committed reference equals the regenerated one |
| Status at every version 58 to 67 | verified, no accepted alternate |
| Whole chain 58 to 67 through the operator, five checkpoints | every file read back; ledger rows and high-water mark preserved; receipts and revisions unchanged and unmeasured; signals and scope identical, Person scope absent; ticks identical; chain backfill is exactly `revision + 1` and `identity_restarts = recovery_attempts` on the three chains with attempts; `event_authority` is one `r2`/0 row; every new table empty |
| `0060` Search compatibility gate unset | every target refused with nothing written, including the target that would stop at `0059` |
| Wrong predecessor, partial schema, duplicate apply, wrong digests, expired proof, tick guard | each refused with nothing written |
| Quiet and baseline guards | a pending chain, a projection lease, a prediction lease, a non-off identity writer, a running tick and a released chain each stop the matching file with nothing written |
| One atomic batch | a refused statement ends as `statement_failed`; a lost response ends as `write_uncertain`, the old start is `start_mismatch`, and a new apply from the confirmed checkpoint continues; a partial outcome is not resumed; a write between the two reads is `intervening_write` |

## Limits

The ledger, receipt and revision tables are checked by count, high-water mark and an aggregate witness, not by whole-row digest (see the runbook). The offline database is built from the repository chain, so it proves nothing about live drift: a live `--status` of v58 is still needed to confirm that the reference matches production, in particular `canonical_producer_chain`. The external quiet facts, the serving Worker version and the Search compatibility gate are not observable here.
