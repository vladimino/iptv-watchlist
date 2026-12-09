# AIR-900: Personal G1 combined schema candidate and atomic-batch operator package, offline proof (9 Dec 2026, revised after owner review)

**No production operation was performed.** No D1 or R2 read or write, schema apply, capture, flag, Task, Access change, seed or upstream call. All proofs ran on scratch SQLite built from the real chain `0001`..`0072` (head at preparation). The live schema version, the Watchlist marker and the Letterboxd mode were **not observed**; they are re-read at admission. Dates and counts below are offline measurements, not production state. Plan and GO template: [Personal G1 runbook](../../runbooks/personal-g1-apply.md).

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

## Review round 1 (HOLD, 9 Dec 2026) and what changed

The owner's preparation review of head `1ff26ec` found that the first revision (two batches under a Watchlist hold, generator-fed operator) was not a safe operation boundary. Changes in this head:

1. **Production consumes the admitted numbered file only.** The operator reads `migrations/<file>` from the tree and verifies SHA-256 and git blob; no numbered file means `not_admitted`, wrong bytes `file_not_pinned`, a changed dependency pin (`src/watchlist-listing-evidence.js`, `src/watchlist-d1.js`) a different manifest digest; each refuses with zero writes (tested). The generator exists only for offline review. The reference regenerates from an admitted tree after the carriers are retired, and the tests no longer pin the registry head (fixtures are built from 0001..0072).
2. **One atomic batch instead of two batches under a hold.** Guard (authority `d1`/`open` at the pinned generation and the pointer at the pinned version, asserted inside the batch), the admitted 68 statements, the capability INSERT: 70 statements, committed together or not at all. "Schema installed, capability empty" is unreachable from this operator, so the capture-only recovery path asked for in P1.3 is not needed; the out-of-protocol state is reported (`schema_without_capture`, `capability_invalid`), never adopted or repaired.
3. **No hold, no 503.** `hold-capture` and `release-capture`, their tests and the edits to `src/watchlist-cutover.js` and `scripts/watchlist-cutover-production.mjs` were removed (those files equal main). Basis: ADR 0246 7.1 step 4 defines AIR-901 catch-up for exactly the old-code publication after activation; the old-writer drain of 6.4 belongs to the G3 flip. The writer audit and the list of what is and is not compared under natural activity are in runbook section 6. The decision to keep a hold at G1 is left to the owner as an explicitly designed separate step (runbook section 12).
4. **Honest results.** `holdPreserved` is gone from every error path (there is no hold). The tautological lost-capture assertion was replaced by exact cases: lost before commit, lost after commit (reconciled read-only to `already_at_target`), unreadable readback, readback mismatch, interleavings immediately before the batch on the real schema (a foreign hold, a generation bump, authority leaving `d1`, an old-code publication moving the pointer; each aborts the whole batch with `drift` reported), a natural publication between commit and readback (not a failure) and a foreign hold after the commit (reported as `marker`).
5. **No unsupported duration bound.** The runbook states a measured offline call budget (not a production ETA), the real interruption (none for readers; one D1 transaction), and that evidence stays empty until the pointer moves under a natural new-code publication or AIR-901 seeds.

Findings kept from the first round: (a) `src/ratings-d1.js` probes `personal_stage` and adds a slice fence once it exists; on the installed empty table every fence passes (proved), so legacy ratings writes keep their effect; no other Worker module names a G1 object. (b) A refused publication leaves its pre-promotion staging rows (existing behaviour, observed). (c) An old-code publication is not stopped by the schema or by an unsealed capture; it leaves `captured_through` behind the pointer and the next publication refuses `conflict` until AIR-901 catch-up.

## Delivered in the preparation PR

`scripts/personal-g1-candidate.mjs` (offline generator), `scripts/personal-g1-window-production.mjs` (dormant owner-only operator, its own manifest, reference and digest; the shared window operator and every earlier window pin are untouched), `scripts/d1-migration-window-reference.mjs` (`buildV72Reference`, `--v72`, reads the admitted file once present), `scripts/d1-migration-window-v72-reference.json` (724 definitions at v72, +64), tests `personal-g1-candidate`, `personal-g1-window`, and the documentation (runbook, registry, schema contract, Watchlist runbook, indexes). No change to `src/` or to the cutover tooling.

## Tests run (offline)

`node tests/personal-g1-candidate.mjs`, `personal-g1-window.mjs`, `watchlist-listing-evidence.mjs`, `watchlist-cutover.mjs` (unchanged), `personal-facts-writer.mjs`, `personal-facts-reader.mjs`, `personal-reassignment.mjs`, `personal-diary.mjs`, `personal-control.mjs`, `personal-guards.mjs`, `personal-baseline.mjs`, `personal-consumers.mjs`, `migration-index-docs.mjs`, `d1-schema.mjs`, `test-classification.mjs`; the full `npm run test:all` and `npm run build` results are recorded in the pull request.

## Not proven here

The live preflight (schema version, marker, pointer, Letterboxd mode, deployment record), the production write count and latency of the batch, behaviour on a deployed mixed-version fleet, and the actual wall time of the batch. Provider limits were checked only against the constants the operator already enforces (2 000 statements, 100 KiB a statement, 8 MiB a batch).
