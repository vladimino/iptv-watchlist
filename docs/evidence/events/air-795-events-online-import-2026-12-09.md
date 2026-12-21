# AIR-795: Events online bulk history import — execution and stable-pass parity

8–9 December 2026 (UTC). Executed under the owner GO recorded on [PR #1378](https://github.com/vladimino/iptv-watchlist/pull/1378#issuecomment-7523198581) (8 Dec 2026 17:17 Madrid) from a clean worktree at reviewed commit `aee5810b920e32dfb7c30b8756e216ed567f495c`, driver `scripts/events-history-import-production.mjs`. This is the **online bulk copy of ADR 0240 decision 8 H1 step 1** only. Aggregates only: no key, etag, event id or body appears here. It is **not** the final fenced parity (`accepted` stays `false`; that is [AIR-720](https://trello.com/c/yO6f8omz)).

## Boundaries held

- Pins: `--pins` equalled the plan table; composite `69486c3e33e982f9554e347f255d75a32dc6b6def7b5fbef75d3f44b2bdfc4d0`; every write carried `--target iptv`, `--confirm`, the composite and the GO link.
- Target: production D1 `iptv`, schema v71 throughout, Events authority `explicit_r2` generation 0 before, during and after. Legacy writers kept running; no R2 write; no final pass, quiescence, authority switch, flag, Scheduled Task, Access change, restore or migration.
- R2 reads: strict `events/items/` listing and conditional reads only, plus conditional GETs of the six candidate keys of the three conflict groups and one GET of `enrichment/removal-rating-lookups.json`. Zero driver retries.

## Starting state differed from the GO (disclosed)

The GO and runbook expected an empty manifest. Before the first invocation of this run the manifest already held baseline pass 1 (complete, 2,169 listed, new 2,169) and 250 `held` rows (1,919 `listed`), with no open exception. Who ran that baseline and first read sweep is not recorded on the card, and no carry file existed. The owner decided to continue from the current manifest (measure, then read from the manifest, without a carry file). The 250 already-held rows were not re-read; the read sweep scanned only `listed` rows. The Controller should establish the origin of that earlier run.

## Measure (read-only)

| Aggregate | Value | Bound |
| --- | --- | --- |
| Objects / bytes | 2,171 / 1,940,776 | AIR-792 planning input: 2,102 / 1.9 MB |
| Mapped / exceptions | 2,171 / 0 | |
| Logical ids / multi-key ids | 2,168 / 3 | |
| Max references | 6 | `INLINE_MAX_REFS` 1,000 |
| Max sources | 0 | 100 |
| Max details bytes | 3,020 | 90,000 |
| Max field bytes | 72 | 80,000 |
| gone / changed | 0 / 0 | |

Types: enrichment 1,197, discovery 563, watchlist 118, ratings 83, started 70, epg 69, catalog_enrichment 44, canonical_producer 21, catalog_posters 4, unstarted 2; two film-field normalizations. No bound was exceeded, so no staging decision arose.

## Sweeps and operational events

- **Read:** 8 bounded invocations at `--max-rows 250`, threaded by `--after` plus carry, final verdict `done`, 0 exceptions, 0 gone/changed/absent.
- **Apply:** invocations 1–7 imported the corpus (the first conflict group appeared in invocation 7). Invocation 8 was terminated by the session's background time limit mid-run; the manifest was reconciled with `--status` (consistent, no `writeState: unknown`, counts summing to the corpus) and the loop resumed from invocation 7's carry. Invocation 9 failed once with `reason: network`, `writeState: none`, `writes: false`; it was re-run by hand once after the known no-write outcome. The sweep then stopped at verdict `owner_decision` with 6 open `conflict_multi_key` exceptions (3 groups of 2 keys; 2,163 imported).
- **Owner decisions (3 conflict groups, all `enrichment` events):** per group the key with the smaller numeric prefix (the newer by time) is `canonical`, the other key `evidence` without alias (`register_alias` 0), each bound to its exact etag with the [recorded owner decision](https://trello.com/c/zY7U82fO#comment-6b1906d21f8eb2a13ef2c4a0) as approval source. In every pair the two keys had equal size and differed only in time fields (`occurredAt`; for two groups also `startedAt` and `finishedAt`), the later key being newer by 23 s, 55 min and 56 min. The three `canonical` insertions were first refused by the schema check `decision <> 'canonical' OR register_alias = 1` (an argument error: nothing was written, `writeState` labelled `unknown` by the driver's conservative classification; the unique key excludes a duplicate) and were repeated with `register_alias` true, which registers the canonical key and does not change the owner's choice. The following apply sweep resumed the groups: imported 3, evidence 3, verdict `done`.

## Stable verification

| Pass | Listed | new | changed | unchanged | absent |
| --- | --- | --- | --- | --- | --- |
| 1 baseline (earlier run, see above) | 2,169 | 2,169 | 0 | 0 | 0 |
| 2 verification | 2,181 | 12 | 0 | 2,169 | 0 |
| 3 verification | 2,181 | **0** | **0** | 2,181 | **0** |

The 12 objects of pass 2 were written by the running legacy writers; read and apply imported them (12). After pass 3 both sweeps answered `done` (examined 0) with `openExceptions` 0. Manifest: `imported` 2,178 and `evidence` 3 (2,181).

## Legacy removal-link, parity, readiness

- `--legacy-link` over one GET of the removal queue document (2,483 B): candidates 0, match 0, **`settled: true`**. No index and no DDL.
- `--parity` against pass 3: **`ok: true`**, 2,181 checked, 0 mismatches; feed order 2,178 equals legacy order 2,178, `tieOnly` false (the 3 evidence keys are not in the feed).
- `--readiness`: **`ready: true`, `accepted: false`** (`finalPassMissing`; the expected value here).

## What this does not show

- Not the final fenced parity: legacy writers were running, so objects written after pass 3 will be found by a later pass; the stable pass is a point-in-time proof. Quiescence, the final pass and the authority switch are AIR-720.
- No natural-run or reader acceptance: archive rows stay hidden while the marker is `r2`.
- The origin and exact content of the earlier baseline and first read run are unknown (see above); this run's counts include it only through the manifest state read at the start.
- Local `--out-file`/carry artifacts carry keys and etags and were kept outside the repository.
