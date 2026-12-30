# Migration 0123 apply (AIR-1291), 30 December 2026

Owner operation GO given on 30 December 2026. Target: production D1 `iptv`. File SHA-256 `b721413ee903678979a1c16401d61ea41aca184c0ebe6eea9070a8720ed45b56`.

- Precheck: version 122, `schema_contract_no_downgrade` present, no `person_gender_source`.
- Bookmark before: `00002bf1-0000054f-00005151-a9c6a12a83cf949e2de69006637aca76`.
- One batch through the D1 query API (not `wrangler --file`: the session token was refused by wrangler), 10:57 UTC. Rows read/written per statement: 1277/0, 1/2, 2/1.
- Readback: version 123, table present with the SQL of the file.
- Bookmark after: `00002bf1-00000567-00005151-2ae6f341d23fd10110dc946cb2058f1a`.
