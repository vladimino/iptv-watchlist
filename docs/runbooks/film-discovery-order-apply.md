# Canonical Film discovery order, migration 0078

**Update 15 Dec 2026:** applied to production D1 `iptv` at 10:23:02 UTC under the owner L3 GO ([evidence](../evidence/d1-migration/air-944-0078-apply-2026-12-15.md)). The operator readback is schema 78, the same cohort of 15519 films, `discoveryNonNull` 0. [Independent Controller acceptance PASS](https://trello.com/c/qAJYGRXv#comment-6b211d76fb0de78f9972226f). Do not repeat the apply. The status text below is the preparation and is kept as history.

**Status:** numbered. The owner assigned **0078** to AIR-944 on 14 Dec 2026. **This page is not an apply GO.** A deploy applies nothing. Code rollback does not drop the columns.

[`migrations/0078_film_discovery_order.sql`](../../migrations/0078_film_discovery_order.sql) guards a complete version 77, applies `FILM_DISCOVERY_ORDER_DDL` from `src/film-discovery-order.js` (the executable body of [`migrations/staged/film-discovery-order.sql`](../../migrations/staged/film-discovery-order.sql)), and raises the version to 78. Five nullable columns on `film` and the expression index `film_discovery_order`. No film row is rewritten. No backfill. No Discovery, TMDB, prediction, flag or Task change.

Pins: SHA-256 `6983c376765651ba7ec5484cd2dfe2e8a2792687a73de368163537f5b2e48ad2`, git blob `c9e14d844c6662dc836259256fafe14c5233297a`. Manifest SHA-256 `635dab9e900d4e052972ad7fd64e1a1be13ef4c2c2f5e9f75d54b593b5af7924`. Reference SHA-256 `20709d0fca02e23967cb992e95688deee14fd0bb867537cbf34948834f175066` (`scripts/d1-migration-window-v77-reference.json`).

The operator is the existing shared script, one window:

```bash
node scripts/d1-migration-window-production.mjs --status --target iptv --window v77
node scripts/d1-migration-window-production.mjs --apply --target iptv --window v77 --through 78 --start 77 --confirm apply --manifest-sha256 635dab9e900d4e052972ad7fd64e1a1be13ef4c2c2f5e9f75d54b593b5af7924 --operator-sha256 <operator digest printed by status>
```

Do not run `--apply` from this page. `--status` is the read that an authorized session may take before a separate apply GO.

**Readback.** The DDL proof is `chain.verified`: the stored `film` definition and `film_discovery_order` SQL match the v77 reference, including CHECK text. Film preservation is the catalog count already used for large tables: the first read pins `MAX(rowid)`, and every later read is `COUNT(*)` of `rowid` at or below that ceiling plus `COUNT(*)` of non-null discovery columns inside it. Neither statement returns a film row. A film inserted after the pin is outside the cohort, including an insert between the two preflights. A drop in that count stops the apply. Discovery values inside the cohort must stay zero. A live edit of an existing title is not a DDL failure. A version that stayed at 77 while a column or the index exists is `write_uncertain`, not `not_landed`. A MAX or COUNT that is not exactly one row whose `n` is a raw nonnegative safe integer is unreadable. `false`, `true`, a string, an array, a fraction, a negative or an unsafe number is not coerced. That stops a preflight before any batch. The same shape after the batch is `write_uncertain`, never a pass and never a retry. A rejected batch that leaves version 77, the columns absent and the index absent is `statement_failed`. There is no destructive rollback: the version never goes down.

Offline cost of that readout on a v77 chain, SQLite VM steps, 800 films and no discovery values: `MAX(rowid)` is 15 steps and `COUNT(*)` at that ceiling is 3,211 steps. Each statement returns one row. `tests/d1-migration-window-v77.mjs` records those two numbers.

**Cost already measured** on a v77 chain (SQLite VM steps): each of the five `ALTER`s is 3,586 at 200 and at 800 films. `CREATE INDEX` is 9,976 at 200 and 39,376 at 800. Planning aggregate about 14,779 films, so the index is on the order of 7×10^5 steps. Seek steps at 2,000 and 4,000 films stayed flat (first 4411, older 4513, tie 4335, zero 4713).

Offline proof: `tests/d1-migration-window-v77.mjs` and `tests/film-discovery-order-candidate.mjs`. The candidate helper is not a second production verifier.
