# AIR-719: the `canonical_producer_chain` alternate accepted for versions 56–61

2 Dec 2026. Offline change of the migration-window operator. **No migration was applied.** This record is not a GO for any apply.

## Decision

The owner decided on the [AIR-719 card](https://trello.com/c/ig75hudd) on 2 Dec 2026 after the coordinator's L0 report: extend exactly the previously accepted AIR-603 alternate `table:canonical_producer_chain`, fingerprint `68a792a519e37cfe` (canonical `068fdcaad8e8bc9d`), from versions 38–54 to 56–61. No production DDL rebuild, no change of `0023`, no normalization. See the [AIR-603 evidence](air-603-canonical-producer-chain-drift-2026-11-28.md) for the original drift record. The decision does not authorize an apply, an activation, a retry, a restore or a flag, Task, Access or authority change.

## L0 basis (read-only, same day)

Cloudflare D1 SELECT: schema 56; `event_publication` and the Watchlist wake, ack and watermark tables absent; 17 `canonical_producer_chain` rows, 0 violations of the full canonical `updated_at` CHECK; every query `rows_written=0`. The stored CREATE text equals the current `migrations/0023_canonical_producer_chain.sql` after the single replacement of `substr(updated_at, 11, 1)` by `substr(created_at, 11, 1)` in that CHECK.

## Change

- `scripts/d1-migration-window-reference.mjs`, `scripts/d1-migration-window-v56-reference.json`: the v56 reference lists the one accepted alternate for 56–61 instead of an unconfirmed observation.
- `scripts/d1-migration-window-production.mjs`: the v56 loader accepts only that exact entry (table, type, hash, canonical hash, range); the comparator accepts only that table at that fingerprint inside 56–61. Every other difference stays `changed`. Targets 57 and 58 join 59, 60 and 61, so each file can be its own invocation. `--quiet-until` (UTC, required for the v56 apply) is the expiry of the external quiet proof, enforced before the final reread and at the send boundary (`quiet_proof_expired`). A Time Travel bookmark is taken before every file's final reread (`bookmarks.before<version>`).
- The historical 38–54 manifest, reference and digest, and the SQL blobs `0057`–`0061`, are unchanged.

## Digests of this change

| Item | SHA-256 |
| --- | --- |
| v56 manifest | `8913e11f8279d28001933f7ea773c1bbfda7695b1efb7e646ac489c29ae4c478` |
| v56 reference | `64602ad26b22470cae3b5c611815cd9560b8413c1d7888e4acda1f7523914b2d` |
| historical manifest (unchanged) | `5ef0a8bf05f46664c1203736aa18e924dec2b5ba256ad0ac8299ddcd2508125b` |

The operator digest changes with every edit of the operator file; read it from `--status` on the commit a GO names.

## Offline proof

`node tests/d1-migration-window-v56.mjs` and `node tests/d1-migration-window-production.mjs` on scratch SQLite: the alternate is accepted at pins 56–61 and applied 56→61 on a scratch database carrying the observed text; the canonical text is not reported as an alternate; any other text of the table, another table, another type, another hash and versions 55 and 62 are refused; the expiry is required and enforced, a proof that covers file one but not file two sends the first and stops, and each file gets its own bookmark. Final results (`npm run test:all`, `npm run build`) are in the pull request.

## Not done

No apply, no fresh production `--status` after this change, no L3 plan. The next step is a full fresh `--status` and one bounded L3 plan for `0057`–`0061` with the pins above, external quiet facts with expiry per file, and per-file readback.
