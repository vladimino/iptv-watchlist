# Canonical Film discovery order, migration 0078: not applied

**Status:** numbered and not applied. The owner assigned **0078** to AIR-944 on 14 Dec 2026. Production schema is v77. **This page is not an apply GO.** A deploy applies nothing. Code rollback does not drop the columns.

[`migrations/0078_film_discovery_order.sql`](../../migrations/0078_film_discovery_order.sql) guards a complete version 77, applies `FILM_DISCOVERY_ORDER_DDL` from `src/film-discovery-order.js` (the executable body of [`migrations/staged/film-discovery-order.sql`](../../migrations/staged/film-discovery-order.sql)), and raises the version to 78. Five nullable columns on `film` and the expression index `film_discovery_order`. No film row is rewritten. No backfill. No Discovery, TMDB, prediction, flag or Task change.

Pins: SHA-256 `6983c376765651ba7ec5484cd2dfe2e8a2792687a73de368163537f5b2e48ad2`, git blob `c9e14d844c6662dc836259256fafe14c5233297a`. Manifest SHA-256 `635dab9e900d4e052972ad7fd64e1a1be13ef4c2c2f5e9f75d54b593b5af7924`. Reference SHA-256 `20709d0fca02e23967cb992e95688deee14fd0bb867537cbf34948834f175066` (`scripts/d1-migration-window-v77-reference.json`).

The operator is the existing shared script, one window:

```bash
node scripts/d1-migration-window-production.mjs --status --target iptv --window v77
node scripts/d1-migration-window-production.mjs --apply --target iptv --window v77 --through 78 --start 77 --confirm apply --manifest-sha256 635dab9e900d4e052972ad7fd64e1a1be13ef4c2c2f5e9f75d54b593b5af7924 --operator-sha256 <operator digest printed by status>
```

Do not run `--apply` from this page. `--status` is the read that an authorized session may take before a separate apply GO.

**Readback.** Landed only when the version is 78, the contract is one row, `chain.verified` is true (the stored `film` definition and `film_discovery_order` SQL match the v77 reference, including CHECK text), every pre-existing film column on rows with `rowid` at or below the pre-batch `MAX(rowid)` has the same digest, and every discovery column is still NULL. A film inserted during the batch has a higher rowid and is outside that cohort. A change to a pre-existing column is `existing_rows` and stops as `landed_invariant_failed`. A version that stayed at 77 while a column or the index exists is `write_uncertain`, not `not_landed`. A rejected batch that leaves version 77, the columns absent and the index absent is `statement_failed`. There is no destructive rollback: the version never goes down.

**Cost already measured** on a v77 chain (SQLite VM steps): each of the five `ALTER`s is 3,586 at 200 and at 800 films. `CREATE INDEX` is 9,976 at 200 and 39,376 at 800. Planning aggregate about 14,779 films, so the index is on the order of 7×10^5 steps. Seek steps at 2,000 and 4,000 films stayed flat (first 4411, older 4513, tie 4335, zero 4713).

Offline proof: `tests/d1-migration-window-v77.mjs` and `tests/film-discovery-order-candidate.mjs`. The candidate helper is not a second production verifier.
