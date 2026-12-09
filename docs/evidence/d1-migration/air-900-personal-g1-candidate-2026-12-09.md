# AIR-900: Personal G1 combined schema candidate and drained-operation package, offline proof (9 Dec 2026)

**No production operation was performed.** No D1 or R2 read or write, schema apply, capture, hold, flag, Task, Access change, seed or upstream call. All proofs ran on scratch SQLite built from the real chain `0001`..`0072` (head at preparation). The live schema version, the Watchlist marker and the Letterboxd mode were **not observed**; they are re-read at admission. Dates and counts below are offline measurements, not production state. Plan and GO template: [Personal G1 runbook](../../runbooks/personal-g1-apply.md).

## Inputs verified against current main (`b850dfe`)

| Carrier | Blob | Changed since the START handoff |
| --- | --- | --- |
| `migrations/staged/personal-facts-relational.sql` | `c8ab8baf3d8689babd82b5e0f9a8462677353d78` | no |
| `migrations/staged/personal-control-relational.sql` | `4d6c6bc53d6524d45be4f50abcc365773ceec60a` | no |
| `migrations/staged/watchlist-listing-evidence.sql` | `b8e8457b8018df1232c1094204347a2ffb4a718c` | no |

Registry head `0072` ([AIR-727](https://trello.com/c/Cm3N2hHa), applied 9 Dec 2026 per its evidence; the reference of this package reproduces its 724 definitions). Open PRs checked (15): none adds a numbered migration file. No number is reserved; `73` is a tentative candidate.

## Result of the candidate (tentative number 73)

- One predecessor guard (exact version 72, the no-downgrade trigger present, none of the 64 objects present) and one bump 72 to 73; the three carriers embedded verbatim, in dependency order.
- 68 statements (1 guard, 30 tables, 17 indexes of which 2 unique, 17 triggers, 2 seed inserts, 1 bump), 56 021 bytes, largest statement 2 362 bytes; candidate SHA-256 `a65350a9811c03cf03a3d167f8c721dc5ba54fc594e7b41b74ae352d1bef298a`, blob `5623962054a8bdd3bd1f2904417e404a4b5b7dca`.
- On a populated v72 predecessor: every pre-existing definition byte-identical, every pre-existing row identical (all tables compared), exactly 64 objects added, seed rows exactly `personal_guard` id 1 and `personal_removal_control` id 1, `personal_stage` empty, `watchlist_listing_capability` empty, the Watchlist pointer untouched. Fixture time about 15 ms (scratch SQLite; not a production measurement).
- Refusals, each leaving the database identical: wrong predecessor (71), duplicate apply, partial schema (three different objects pre-created), a contract without its no-downgrade trigger, a candidate for another number.

## Findings reported to the Controller and owner

1. **The drain tooling does not exist for the live list.** `hold-rollback` requires EPG liveness and a closed Letterboxd mode (rollback-shaped) and `release` pins the version-1 bootstrap import. This PR adds the minimal dormant transitions `hold-capture` and `release-capture` (marker write only, current snapshot pinned with drained effects). A hold makes Watchlist readers and the EPG run answer 503 `watchlist_writes_held` for the interval: a product impact for the GO (runbook section 12).
2. **A pre-existing probe reads a G1 object.** `src/ratings-d1.js` probes `personal_stage` and adds a slice fence statement once it exists; on the installed empty table every fence passes (proved), so legacy ratings writes keep their effect. No other Worker module names a G1 object.
3. **A refused publication leaves its pre-promotion staging rows** (`watchlist_staging`, `watchlist_member` of the unpromoted id) while the capability is absent with the objects present; nothing a publication is (pointer, snapshot, change, effect, ledger, evidence) is written. This is the existing staging behaviour, observed, not introduced here.
4. **An old-code publication is not stopped by the schema nor by an unsealed capture**; it leaves `captured_through` behind the pointer and the next publication refuses `conflict` until AIR-901's catch-up. Only the drain prevents it during the window.

## Delivered in the preparation PR

`scripts/personal-g1-candidate.mjs` (generator), `scripts/personal-g1-window-production.mjs` (dormant owner-only operator, its own manifest, reference and digest; the shared window operator and every earlier window pin are untouched), `scripts/d1-migration-window-reference.mjs` (`buildV72Reference`, `--v72`), `scripts/d1-migration-window-v72-reference.json` (724 definitions at v72, +64), `src/watchlist-cutover.js` and `scripts/watchlist-cutover-production.mjs` (`hold-capture`, `release-capture`), tests `personal-g1-candidate`, `personal-g1-window`, `watchlist-cutover`, and the documentation (runbook, registry, schema contract, Watchlist runbook, indexes).

## Tests run (offline)

`node tests/personal-g1-candidate.mjs`, `personal-g1-window.mjs`, `watchlist-cutover.mjs`, `watchlist-listing-evidence.mjs`, `personal-facts-writer.mjs`, `personal-facts-reader.mjs`, `personal-reassignment.mjs`, `personal-diary.mjs`, `personal-control.mjs`, `personal-guards.mjs`, `personal-baseline.mjs`, `personal-consumers.mjs`, `migration-index-docs.mjs`, `d1-schema.mjs`, `test-classification.mjs`; the full `npm run test:all` and `npm run build` results are recorded in the pull request.

## Not proven here

The live preflight (schema version, marker, pointer, Letterboxd mode, deployment record), the production write count and latency of the batch, behaviour on a deployed mixed-version fleet, and the actual interval length under the hold. Provider limits were checked only against the constants the operator already enforces (2 000 statements, 100 KiB a statement, 8 MiB a batch).
