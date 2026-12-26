# Migration 0111: production apply and schema readback — 26 December 2026

[Apply runbook](../../runbooks/catalog-enrichment-attention-index-apply.md) · [AIR-1182](https://trello.com/c/1DssniR3) · [owner GO](https://github.com/vladimino/iptv-watchlist/pull/2332#issuecomment-8080861018)

Target: production D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`). All times are UTC. The apply was run by the Controller of the AIR-1181 stream. A separate session, which applied nothing, made the readback in the second section and wrote this record.

## Apply record (reported by the Controller)

| Item | Value |
| --- | --- |
| Precheck, 08:24:22 | version 110, `catalog_enrichment_state_attention` absent, `catalog_enrichment_state` 91,886 rows |
| Time Travel bookmark before | `00002a57-0005d675-0000514d-0973250a87d2e4bccfbdbc199ec43a9f` |
| Apply | one attempt, 08:26:35.477 to 08:26:36.382 |
| File SHA-256 | `3e81a94747c4097ab6a5e726725a5769133a0f272fc4e391f283275979922ac2` |
| Guard: rows read / written | 3,301 / 0 |
| `CREATE INDEX`: rows read / written | 91,897 / 10 |
| Version raise: rows read / written | 2 / 1 |
| Readback | version 111 with the file's note; index SQL equal to the file; plan `SCAN catalog_enrichment_state USING INDEX catalog_enrichment_state_attention` |
| Time Travel bookmark after | `00002a57-0005d741-0000514d-97c697b049bf5be57277479812ac5d2a` |

**Deviation from the runbook.** The file was not applied with `npx wrangler d1 execute --file`. Its statements, with the comments omitted, were sent through the D1 query API as one multi-statement request. The SHA-256 above identifies the file the statements were taken from, not the bytes sent.

**Concurrent writer.** A Predictions run was writing to the database at the same time (reported by the owner). Whether the apply delayed or affected that run was not checked.

**Owner's request to hold (reported by the Controller).** The owner asked to hold the apply until Predictions had finished. The Controller saw that request only after the apply had completed (08:26:36) and told the owner so. The owner then replied that it was fine («а, ну и ладно тогда»).

## Independent readback

Two read-only metadata queries, after the apply:

| Query | Result |
| --- | --- |
| `SELECT id,version,note FROM schema_contract` | one row: `id` 1, `version` 111, note `Schema v111: catalog_enrichment_state_attention index (AIR-1181). Follows a complete version 110.` |
| `SELECT type,name,sql FROM sqlite_master WHERE name='catalog_enrichment_state_attention'` | one object: `index`, SQL equal to the `CREATE INDEX` statement of the file (without the final `;`) |

The file in the checkout of `main` has the SHA-256 above and git blob `24c786c78fa639ec0260b4f9a8b91066863b2c90`.

**Schema 0111 is applied and accepted.** Acceptance covers the installed schema, not the features that use it.

## Not checked

- `GET /api/admin/settings?view=attention` answering `available: true`, which [AIR-1182](https://trello.com/c/1DssniR3) and the runbook also require. It was not called.
- The query plan: the independent session did not run `EXPLAIN`; the plan above is the Controller's readback.
- The row counts, times, bookmarks and `rows_read`/`rows_written`: taken from the Controller's report, not read again.
- The change of the `due` count on the Settings page, and the effect on the concurrent Predictions run.
