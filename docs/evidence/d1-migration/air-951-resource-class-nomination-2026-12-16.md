# AIR-951 resource-class carrier: number nomination package — 16 December 2026

[AIR-951](https://trello.com/c/8afyVxpR) · [ADR 0260](../../adr/0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md) (Accepted, option B) · offline preparation after the dormant delivery in [#1657](https://github.com/vladimino/iptv-watchlist/pull/1657) (merge `a54d965380edccd11bb83dc4c36f17a3164a67cb`).

**Update 16 Dec 2026: the Product Owner assigned 0083 to AIR-951** ([assignment recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/1662#issuecomment-7776531359)). The numbered package is migration `migrations/0083_upstream_cooldown_resource_class.sql` (SHA-256 `7c3f032b1201f753bc8d083542c79d0768c85272b63d84e8e0dd9224dbfc99a5`, git blob `05b7742ce02e4b08f9daf4865c1f67adcf41ecb1`, the staged carrier byte for byte behind a strengthened fail-closed guard), with the shared operator window `v82` (v82 to v83), its reference and the [apply plan](../../runbooks/upstream-cooldown-resource-class-apply.md). Assignment only: **nothing is applied and nothing is activated**; the exact apply and the isolation switch remain separate owner gates, and the E1/E2 evidence stays `insufficient`. The draft hash below (N = 83) is superseded by the numbered pins. Named Executor: Claude Code. Live L0 read by the Controller, 16 Dec 2026 14:45:16.591 UTC, D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`): `schema_contract` id 1 version 82, legacy `upstream_cooldown` and `upstream_coordination` DDL, two retained general rows (`letterboxd`, `wikidata`), coordination `enforce` revision 2, 1 023 rows read, 0 rows written. The immediate predecessor 0082 is applied and accepted under [AIR-720](https://trello.com/c/yO6f8omz). The apply is delivered and accepted within AIR-951 (owner clarification of 16 Dec 2026: no separate apply card; 0082 acceptance under AIR-720 E1.2 is the predecessor evidence, not Events C2).

**This package reserves and assigns no number, applies nothing and activates nothing.** Number assignment, the exact apply and the isolation switch-on are three separate owner decisions ([schema delivery gate](../../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)). Nothing here is production evidence beyond the read-only L0 observation recorded below.

## 1. Exact file and pins

| Item | Value |
| --- | --- |
| Carrier (unnumbered, merged) | `migrations/staged/upstream-cooldown-resource-class.sql` |
| SHA-256 of the staged bytes | `74ff41a6fd3b4f6dfcb15b8ecf5e30eb567e41176cb5470b880820feeb8f1aed` |
| Git blob | `c72ca7cd8a2a51a95f173f3e68b16cfbf0c800ee` |
| Next free number by the active chain | 0083 (proposal only; the owner assigns). The last numbered file is `0082_event_write_admission.sql`, applied 16 Dec 2026 per the registry |
| Draft form | `node scripts/upstream-cooldown-resource-class-package.mjs --number N` prints the pins, `--print` the exact bytes. For N = 83 the draft is 2 454 bytes, SHA-256 `9301365cf190ba8981e96c18b0fa5da02046cbe8ef04f85751730d7cc293611d` |

The draft is the staged file with comments removed, preceded by a fail-closed guard and followed by the monotonic raise `schema_contract` N-1 to N (the 0082 shape). The pins of the final merged numbered bytes are re-verified by the Controller after the number is assigned; a different N changes the draft hash.

## 2. Chain and dependency check (16 Dec 2026, from the repository and GitHub)

- Active chain: `migrations/0001` to `0082`, no gap after 0082. No open pull request adds a `migrations/NNNN_*.sql` file at the time of this check (all 13 open PRs inspected), so no competing number is pending. The Controller re-checks `main` and open PRs at final review and merge.
- Predecessor: the guard requires `schema_contract` to be one row at version N-1 with the no-downgrade trigger, both `upstream_cooldown` triggers and the `upstream_coordination` table present, no leftover `upstream_cooldown_next`, no `letterboxd:diary` in the live `upstream_cooldown` DDL and no `resource_isolation` column. Any other state stops before an object changes.
- Live schema readback: not available to the Executor in this session (no authorized read of `schema_contract`). The Controller verifies the live predecessor version and both object definitions immediately before an approved apply; an unavailable readback is a blocker, not an assumption.

## 3. Risk class: Elevated (not compatible-additive)

`upstream_cooldown` is rebuilt (SQLite cannot widen a CHECK) and both live triggers are recreated; `upstream_coordination` gains one defaulted column. Expected write set: the existing `upstream_cooldown` rows (at most one per scope, three access scopes, so at most three rows) are copied, one DDL rebuild, one `ALTER`, one version raise. No data rewrite beyond the copy, no index build on a populated table, no new row, no class row. The statements run as one atomic D1 batch. Cost is bounded and trivial; the elevated class comes from the rebuild and the triggers, so the Controller verifies preservation and trigger readback after apply.

Writer and reader impact: the cooldown guard writes `upstream_cooldown` per request-failure signal and reads it per Letterboxd/TMDB/Wikidata request. A request landing between the drop and the rename inside one atomic batch cannot observe a missing table; the batch is a single transaction. A quiet window is not needed for correctness, but the safest time is the interval after a natural slot closes (the guard can then be read once for the rows and once after). Old coordinators in flight keep writing the general key, which the rebuilt table accepts.

## 4. Compatibility matrix (offline proof)

| Serving code | Schema before apply | Schema after apply |
| --- | --- | --- |
| Pre-#1657 code | works | works: the three access scopes and the legacy write/read of the general row are unchanged (`tests/upstream-cooldown-resource-class.mjs` section 9) |
| Merged code (#1657, dormant) | works: the missing column is the genuine old schema, isolation off, general row only (section 9) | works: the switch defaults `off`; no class row is written until the owner switches on; existing class rows, if any, are still enforced on read |

## 5. Offline proof over the real chain

`tests/upstream-cooldown-resource-class-package.mjs` (core suite) applies the draft for the next free number over the real migrations through 0082 on scratch sqlite and checks: the staged bytes are the carrier; a populated `upstream_cooldown` and `upstream_coordination` keep every row byte for byte; the switch is `off`; both triggers behave after apply (a shortening and a delete are refused); a class key is admitted and an unlisted key is refused; the version rises once; a second apply, an older or later version, a leftover rebuild table, an already widened table, an already present switch column and a missing trigger each fail closed with every object and row unchanged. The existing staged-package checks in `tests/upstream-cooldown-resource-class.mjs` section 2 remain.

## 6. Apply gate (not requested here)

An exact owner apply GO is a separate decision, recorded before execution, and the accountable actor is the stream Controller. The migration window operator (`scripts/d1-migration-window-production.mjs`) has no window for this number yet; adding the window, manifest pin and operator test is the step after the owner assigns the number and belongs in the numbered PR. Recovery: the carrier is atomic, so a failed apply leaves the previous schema; after a successful apply the rebuild is not reversible by code rollback, and the switch is the only runtime control. Nothing in this package changes a flag, mode, schedule or Scheduled Task, and no production write or upstream request was made.

## 7. Historical L0 evidence for E1/E2 (availability check, read-only)

One read-only L0 observation (`ratings_sync_status`, 16 Dec 2026 14:38 UTC, `sideEffects: none`) returns the last eight closed slots with their phase outcomes (Ratings and Watchlist `finished`, `blocked`, `rate_limited`, `committed`) and the last ten Ratings runs. It does **not** return the per-slot Watchlist reason, the snapshot receipt, the decision-5 facts (header or body challenge, `Retry-After`, redirect state), the cooldown rows actually written, or any mode history of `upstream_coordination`. Slots 15 Dec 22:30, 16 Dec 04:30 and 16 Dec 10:30 show Ratings `blocked` and Watchlist `rate_limited`, which could be a genuine 429 or a cooldown skip; that cannot be told apart here, so each is `unknown`. This is **not** `supports`: the dated report [air-951-resource-class-passive-report-2026-12-16.md](../letterboxd/air-951-resource-class-passive-report-2026-12-16.md) stays `insufficient` and the general guard stays. Natural post-deploy evidence (the 16:30 slot and later) is for the Controller to observe; it creates no obligation to add extra requests.
