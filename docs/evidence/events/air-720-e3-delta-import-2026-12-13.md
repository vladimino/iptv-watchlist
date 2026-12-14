# AIR-720 E3: Events delta import, 13 and 14 December 2026 (two parity STOPs, then parity and readiness PASS)

Aggregates only: no keys, etags, bodies or credentials. Executed under the recorded owner GO of the [AIR-720 card](https://trello.com/c/yO6f8omz#comment-6b1f0849056eb8d141c836a3) for the bounded E3 boundary of [events-c2-e2-e3-envelopes.md](../../runbooks/events-c2-e2-e3-envelopes.md). **Historical: this page grants no repeat operation.** The Controller's acceptances are recorded on the card: E3.0 to E3.5 and the two earlier read-only STOPs were accepted on the sanitized reports at the time (parity and readiness were then incomplete); the later guarded continuations recorded below ended with parity and readiness passing for the retained manifest of pass 5, each under its own recorded owner GO, which is consumed. E2 and E4 stay independently gated and the final fenced pass (E4.3) remains mandatory.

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

## Second STOP: one-time read-only continuation (14 December 2026, Madrid)

Executed under a separate, read-only owner GO on the [AIR-720 card](https://trello.com/c/yO6f8omz#comment-6b1f2d519d8e8b96ed2ec84f), on the same clean checkout `347bb628cffaa4de295c53084801cac6ec203e54` and composite `824ed8336ec27943cae792b4bf271bddc57b9ad9de85f18c7e5d52061596f800`. The first STOP above is unchanged history.

| Item | Result |
| --- | --- |
| Preconditions (fresh `--pins`, `--status`, SELECT-only aggregate) | schema 74, import schema present, authority `explicit_r2` generation 0, `event_record` / `event_legacy_key` / `event_import_manifest` 2,250 / 2,250 / 2,253, `event_stage` 0, pass 5 both latest complete and latest attempted, no open exceptions, no parallel importer |
| Fresh read-only removal-queue copy and `--legacy-link` | candidates 0, no match, `settled` true |
| One `--parity` | `reason: network`, `writeState: none`, `writes: false`, no result and no output file |
| `--readiness` | not run: it needs the parity result |
| After the stop (SELECT-only and `--status`) | 2,250 / 2,250 / 2,253, `event_stage` 0, r2/0, latest attempted pass still 5, provider `rows_written` 0; no listing, read, apply or any other write in this continuation |

The cause is **not established**: the operator normalizes failures of both the R2 and the D1 transport to `network` and the read-only parity path makes no retries, so the output does not say which transport or which request ended the run. Both owner GOs for parity are exhausted. The Controller accepted the sanitized report, not parity; the dated counts are not a claim about the current live corpus. A parity-only remediation (diagnostics and bounded retry of proven read-only requests) is a separate reviewed change with its own execution envelope and GO; it is not part of this evidence page.

## Two guarded continuations: a P2 stop and the passed run (14 December 2026, Madrid)

Both runs used the delivered bounded parity guard ([#1529](https://github.com/vladimino/iptv-watchlist/pull/1529)) and the proposed read-only envelope ([#1539](https://github.com/vladimino/iptv-watchlist/pull/1539)), P0 to P6 of the [envelope](../../runbooks/events-c2-e2-e3-envelopes.md), from a dedicated clean worktree at `6e635feb16fc783ac631d557e1592bc77ede6d09` with composite `2f5f826a4a980b952a312153b96f4098b6bba4cd4872bf59548a41bc02ebf5ff`, against production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`) and the R2 bucket `iptv`. The two STOPs above are unchanged history.

**Run 1: owner GO ([card](https://trello.com/c/yO6f8omz#comment-6b1ffec0ff078922d71ba23f)), STOP at P2 by a local helper error.** P0 and P1 matched. The single removal-queue GET was dispatched, but the one-off local helper (outside the repository) copied the response body as a Buffer while the client returns a stream, and failed before saving the file; `--legacy-link` then refused the missing input (`input_file_unreadable`, `writeState` none). The cause is the helper, not the provider, the data or the parity guard. The queue-read budget was spent, so nothing was retried; the budgeted P5 readback matched P1. Parity and readiness did not run in this attempt.

**Run 2: new owner GO ([card](https://trello.com/c/yO6f8omz#comment-6b2000ddaa77e68b4f6e9080)), PASS.** An offline preflight of the corrected helper with an injected fake fetch passed first (one GET, byte-for-byte readback, JSON `films`, mode 0600; malformed, empty, missing, 503, network and truncated-stream cases stopped with one dispatch and no retry).

| Step | Result |
| --- | --- |
| P0 | `--pins` composite equals the pinned value |
| P1 (before) | schema v75, import schema present, authority `explicit_r2` generation 0; pass 5 both latest complete and latest attempted (verification, listed 2,253, unchanged 2,253, new / changed / absent 0, no cursor); manifest `imported` 2,250 and `evidence` 3; `event_record` 2,250, archive 2,250, `event_legacy_key` 2,250, `event_import_manifest` 2,253, `event_stage` 0; open exceptions, unsettled rows and non-complete passes 0; provider `rows_written` 0; one executor, no parallel importer, disposition or cleanup operator |
| P2 | one fresh queue GET (2,483 bytes, 4 films, private); `--legacy-link`: candidates 0, `noMatch` 0, `match` 0, `settled` true |
| P3 `--parity` | `ok` true, pass 5, `checked` 2,253, `mismatchCount` 0, `order.feed` 2,250, `order.legacy` 2,250, `order.matches` true, `objectsFullyRead` 2,253; R2 GET 2,253 of 2,253 completed, D1 reads 4,509 of 4,509, D1 describe 1 of 1, no failure, 0 retries (budget 0 of 60), no terminal stop, accounting zero rows written on every completed read; 1,300,045 ms of the 5,400,000 ms deadline |
| P4 `--readiness` | `ready` true, `accepted` false, latest complete pass 5, kind verification, every blocker 0 or false; every acceptance flag false except `finalPassMissing` |
| P5 (after) | `--status` byte-identical to P1; aggregate identical to P1; `rows_written` 0 |

Invocations: pins 1 of 2, `--status` 2 of 3, aggregate 2 of 2, queue read 1, `--legacy-link` 1, `--parity` 1, `--readiness` 1. Request counts are dispatch counts from the diagnostics, not billed rows read: billed `rows_read` was not captured in the retained accounting and evidence, so it is not claimed. No write, relist, import, schema apply, E2, C2, switch, flag, Task or lease reset occurred in either run.

**Scope.** The PASS covers the retained manifest of pass 5 only. R2-only arrivals after pass 5 are outside it by design, and no live snapshot parity of the whole current R2 is claimed; the final fenced pass of the C2 window (E4.3) remains required, and `ready` with `finalPassMissing` true is not acceptance of the import. The Controller accepted the sanitized report on the card ([acceptance](https://trello.com/c/yO6f8omz#comment-6b200859b3f7c2f37d2eb55c)) without repeating the live reads. Private receipts stay outside the repository until this evidence is reviewed.
