# AIR-720 E3: Events delta import, 13 December 2026 (stopped at the parity step)

Aggregates only: no keys, etags, bodies or credentials. Executed under the recorded owner GO of the [AIR-720 card](https://trello.com/c/yO6f8omz#comment-6b1f0849056eb8d141c836a3) for the bounded E3 boundary of [events-c2-e2-e3-envelopes.md](../../runbooks/events-c2-e2-e3-envelopes.md). **Historical: this page grants no repeat operation.** Independent Controller acceptance is pending and is recorded on the card.

## Boundary

| Item | Value |
| --- | --- |
| Clean checkout | `347bb628cffaa4de295c53084801cac6ec203e54` (detached worktree) |
| Operator composite (`--pins`) | `824ed8336ec27943cae792b4bf271bddc57b9ad9de85f18c7e5d52061596f800`, equal to the GO |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |
| Authority | `r2` generation 0 (`explicit_r2`) before and after; schema 74; one importer |

## Baseline before the first write

`--status` and one SELECT-only aggregate read (`rows_written` 0): `event_record` 2,134, `event_legacy_key` 2,134, `event_import_manifest` 2,137 (imported 2,134, evidence 3), `event_stage` 0, latest complete pass 3, no open exceptions, no interrupted pass. No D1 movement against the 12 December dated counts.

## Steps executed

| Step | Result |
| --- | --- |
| E3.2 verification listing, pass 4 | listed 2,253, new 116, changed 0, unchanged 2,137, absent 0 |
| E3.3 `--read` / `--apply` | read 116, held 116, exceptions 0, `done`; apply imported 116, aliased 0, evidence 0, exceptions 0, pending 0, `done`; post-cycle `--status`: r2/0, no open exceptions |
| E3.4 closing cycle, pass 5 | listed 2,253, new 0, changed 0, unchanged 2,253, absent 0; both sweeps `done`, examined 0, open exceptions 0 |
| E3.5 `--legacy-link` | fresh read-only copy of the removal queue taken after the final clean cycle; candidates 0, no match, `settled` true |

After the operation: `event_record` 2,250, `event_legacy_key` 2,250, `event_import_manifest` 2,253 (imported 2,250, evidence 3), `event_stage` 0, authority r2/0, schema 74, no open exceptions. The growth of 116 equals the `new` count of pass 4. Limits used: 2 of 8 verification listings, 4 of 40 sweep invocations, one parity attempt.

## Stop

E3.6 `--parity` ended with `reason: network`, `writeState: none`, `writes: false`: a read-only transport error with no result and no output file. The envelope allows one parity, so it was **not** re-run by the executor and E3.7 `--readiness` (which needs the parity result) was not run. Whether one read-only re-run after a no-result transport error is covered by the GO is a question to the Controller on the card. No write followed the closing cycle; no switch, flag, Task, Access change, migration, drain, deletion or disposition record was performed.
