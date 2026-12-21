# AIR-873: offline proof of the v58 to v67 window (6 Dec 2026)

**Scope:** offline scratch SQLite only, run by `tests/d1-migration-window-v58.mjs` against the operator `scripts/d1-migration-window-production.mjs` (`--window v58`). No production access, no D1 read or write, no Worker or Scheduled Task change. This is not an apply, not a read-only production status, and not an L3 plan or GO. Procedure: [v58 window runbook](../../runbooks/d1-migration-window-v58-v67.md). Card: [AIR-873](https://trello.com/c/ErCrobvC).

## Populated predecessor

The test builds one v58 database through the real migration chain, opens the Film/Person marker at `d1`/`open`, puts the three identity evidence writers `on` at generation 2 with their history, sets provenance to `enforce` at revision 2 and activates the rated scope (the shape the independent read-only observation of 6 Dec 2026 found in production), and writes the card's sizes through the real triggers: 19,816 identity evidence rows (`0061`), 6,034 applied receipts over 4,984 revisions (`0063`), 1,060 enrichment signals (`0065`), 44 finished ticks (`0066`), 22 stopped Producer chains of which 3 carry recovery attempts (`0067`). Each scenario runs on a copy.

## Result

| Check | Result |
| --- | --- |
| Manifest pins and regenerated reference | the nine files match blob and SHA-256; the committed reference equals the regenerated one |
| Status at every version 58 to 67 | verified, no accepted alternate |
| Whole chain 58 to 67 through the operator, five checkpoints | every file read back; ledger rows and high-water mark preserved; receipts and revisions unchanged and unmeasured; signals and scope identical, Person scope absent; ticks identical; chain backfill is exactly `revision + 1` and `identity_restarts = recovery_attempts` on the three chains with attempts; `event_authority` is one `r2`/0 row; every new table empty |
| `0060` Search compatibility gate absent (offline, by property presence; the operator default is the pinned PR #1321 delivery `search-dark-0060:990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e`) | every target refused with nothing written, including the target that would stop at `0059` |
| Wrong predecessor, partial schema, duplicate apply, wrong digests, expired proof, tick guard | each refused with nothing written |
| Quiet and baseline guards | a pending chain, a projection lease, a prediction lease, an outstanding identity commit witness, a running tick and a released chain each stop the matching file with nothing written; `0061` passes over the active writers and leaves their rows, history, the provenance control, the rated scope and the two fence triggers byte for byte |
| Drifted `canonical_producer_chain` | the fixture holds the one-token drift; without the owner decision it is refused at every version; with it the complete 58 to 67 path passes, derived `0067` DDL included; an unknown drift is refused in both variants |
| Acceptance after readback | an expired proof, or a readback inside the hourly guard at checkpoint E, leaves a committed file that is not accepted; the real atomic rollback of `0067` with attempts is `statement_failed`, not unknown |
| One atomic batch | a refused statement ends as `statement_failed`; a lost response ends as `write_uncertain`, the old start is `start_mismatch`, and a new apply from the confirmed checkpoint continues; a partial outcome is not resumed; a write between the two reads is `intervening_write` |

## Limits

The ledger, receipt and revision tables are checked by count, high-water mark and an aggregate witness, not by whole-row digest (see the runbook). The offline database is built from the repository chain and a one-token drift fixture, so it proves nothing about the complete live schema: a live `--status` of v58 and a full schema comparison are still needed, and owner decision A ([owner decision A, 6 Dec 2026, 21:29 Madrid](https://trello.com/c/ErCrobvC#comment-6b15c5bf402bea196424632f)) accepts the two pinned fingerprints; unknown drift still fails closed. The external quiet facts, the serving Worker version and the Search compatibility gate are not observable here.

## Final pins after the Search gate pin (7 Dec 2026)

- Operator `scripts/d1-migration-window-production.mjs` SHA-256 `a5f9042f84861a0f7e0eaf98e2b8f01fdd31e1b5883e751b56c31f2380eb1d1f` (the pin of `V58_SEARCH_COMPAT_GATE` to [PR #1321](https://github.com/vladimino/iptv-watchlist/pull/1321) `990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e` is the only change).
- Manifest SHA-256 `9e08db6e9a3d8e78faf821e78660537c670dfe3ff2fde0bff17a7c64200ae41e` and reference SHA-256 `fc57fa14a19b675902aea54e4fac95fbae9b4fb01a0a4b1f313779b88edbf563`, unchanged; the nine SQL files, older manifests and references are unchanged.
- This is offline evidence and a pin, not an apply and not a GO. The exact read-only `--status` against production, the fresh serving, quiet and drain evidence and the owner L3 GO follow in AIR-873.
